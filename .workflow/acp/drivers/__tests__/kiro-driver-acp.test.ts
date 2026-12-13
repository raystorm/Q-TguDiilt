import { describe, it, expect } from 'vitest';
import { AgentRefusedError } from '../acp-driver-core/errors.js';
import {
   createDiagnostics, createLogger, fakeAgents, sent,
} from '../acp-driver-core/__tests__/acp-driver.helpers.js';
import { SESSION, failureOf } from '../acp-driver-core/__tests__/failures.helpers.js';
import {
   APPROVE_BY_DEFAULT, ASK_BY_DEFAULT, deny, playTurn,
} from '../acp-driver-core/__tests__/permissions.helpers.js';
import { evaluateToolCall } from '../../governance/engine.js';
import type { GovernanceConfig } from '../../governance/types.js';
import { declaresToolCallGovernance } from '../governed-driver.js';
import type { ToolCallReport } from '../governed-driver.js';
import {
   KIRO_APPEND_JOIN, KIRO_ARGS, KIRO_COMMAND, createKiroAcpDriver, kiroDiffBlocks, kiroWrite,
} from '../kiro-driver-acp.js';

/** What Kiro's V3 server reports at initialize: extension methods and a session list capability. */
const capabilities = (extensionMethods: unknown, list: unknown) => ({
   sessionCapabilities: { list }, _meta: { kiro: { extensionMethods } },
});

const initializeWith = (agentCapabilities: object) => ({ protocolVersion: 1, authMethods: [], agentCapabilities });

const V3 = initializeWith(capabilities(['_kiro/example'], {}));
const LEGACY = initializeWith({});

/** The options Kiro offers with every permission request (recorded, kiro-cli 2.22.0). */
const KIRO_OPTIONS = [
   { optionId: 'accept',        name: 'Allow',        kind: 'allow_once' },
   { optionId: 'always-accept', name: 'Always allow', kind: 'allow_always' },
   { optionId: 'reject',        name: 'Deny',         kind: 'reject_once' },
   { optionId: 'always-reject', name: 'Always deny',  kind: 'reject_always' },
];

/** A Kiro driver over fake agents; each answers initialize as V3 unless told otherwise. */
function makeKiro(count = 1) {
   const { agents, connect } = fakeAgents(count);
   agents.forEach(agent => agent.respond('initialize', () => V3));
   const logger = createLogger();
   const diagnostics = createDiagnostics();
   const driver      = createKiroAcpDriver({ connect, logger, diagnostics });
   return { driver, agents, connect, logger };
}

describe('Kiro launch', () => {
   it('[H] launches kiro-cli exactly as specified, in the service\'s working directory', async () => {
      const { driver, connect } = makeKiro();
      await driver.execute('go');
      expect(connect).toHaveBeenCalledWith({
         command: 'kiro-cli', args: ['acp', '--agent-engine=v3', '--auth-method=cli'], cwd: process.cwd(),
      });
      expect(KIRO_COMMAND).toBe('kiro-cli');
      expect([...KIRO_ARGS]).toEqual(['acp', '--agent-engine=v3', '--auth-method=cli']);
   });

   it('is named kiro and declares tool-call governance', () => {
      const { driver } = makeKiro();
      expect(driver.name).toBe('kiro');
      expect(declaresToolCallGovernance(driver)).toBe(true);
   });

   it.each(['--trust-all-tools', '--trust-tools', '--trust'])(
      '[H] no launch argument equals or starts with %s',
      async flag => {
         const { driver, connect } = makeKiro();
         await driver.execute('go');
         const launched = connect.mock.calls[0][0].args;
         for (const args of [KIRO_ARGS, launched]) {
            expect(args.every(arg => flag !== arg && !arg.startsWith(flag))).toBe(true);
         }
      },
   );

   it('[H] no policy preset and no trust option is ever sent', async () => {
      const { driver, agents } = makeKiro();
      agents[0].respond('session/prompt', async () => {
         await agents[0].request('session/request_permission', {
            sessionId: SESSION, toolCall: { toolCallId: 't', title: 'ls' }, options: KIRO_OPTIONS,
         });
         return { stopReason: 'end_turn' };
      });
      await driver.execute('go', { model: 'auto', context: 'background', onToolCall: async () => 'approve' });
      const traffic = JSON.stringify(agents[0].received);
      expect(traffic).not.toMatch(/"policyPreset"/);
      expect(traffic).not.toMatch(/"trustOptions?"/);
   });
});

describe('Kiro V3 check', () => {
   it.each([
      ['extensionMethods array and sessionCapabilities.list',
       initializeWith(capabilities(['m'], {})), true],
      ['an empty extensionMethods array and sessionCapabilities.list',
       initializeWith(capabilities([], {})),    true],
      ['neither (legacy server)',       LEGACY,                                                false],
      ['extensionMethods only',
       initializeWith({ _meta: { kiro: { extensionMethods: ['m'] } } }),                       false],
      ['sessionCapabilities.list only', initializeWith({ sessionCapabilities: { list: {} } }), false],
      ['sessionCapabilities.list null', initializeWith(capabilities(['m'], null)),             false],
      ['extensionMethods as a string',  initializeWith(capabilities('m', {})),                 false],
      ['extensionMethods as an object', initializeWith(capabilities({ a: 1 }, {})),            false],
      ['extensionMethods as null',      initializeWith(capabilities(null, {})),                false],
      ['no _meta at all',               initializeWith({ sessionCapabilities: { list: {} } }), false],
   ] as Array<[string, object, boolean]>)('the session is allowed or refused '
      + 'by the initialize answer: %s', async (_label, answer, allowed) => {
      const { driver, agents } = makeKiro();
      agents[0].respond('initialize', () => answer);
      if (allowed) { await expect(driver.execute('go')).resolves.toMatchObject({ sessionId: SESSION }); }
      else { expect(await failureOf(driver.execute('go'))).toBeInstanceOf(AgentRefusedError); }
      agents[0].exit(0);
   });

   it('[H] a refusal says V3 is required and how Kiro is launched, '
      + 'ends the process, and the next prompt launches again', async () => {
      const { driver, agents, connect } = makeKiro(2);
      agents[0].respond('initialize', () => LEGACY);
      const error = await failureOf(driver.execute('go'));
      expect(error).toBeInstanceOf(AgentRefusedError);
      expect(error?.message).toContain('V3');
      expect(error?.message).toContain('kiro-cli acp --agent-engine=v3 --auth-method=cli');
      expect(agents[0].methods()).toEqual(['initialize']);
      expect(agents[0].stdinCloses).toBe(1);
      agents[0].exit(0);

      await expect(driver.execute('again')).resolves.toMatchObject({ sessionId: SESSION });
      expect(connect).toHaveBeenCalledTimes(2);
      expect(sent(agents[1], 'session/new')).toHaveLength(1);
   });
});

describe('Kiro permission requests', () => {
   it('[H] an approve selects the allow-once option and a deny the reject-once option, '
      + 'never an always option', async () => {
      const { driver, agents } = makeKiro(2);
      const answers: unknown[] = [];
      for (const agent of agents) {
         agent.respond('session/prompt', async () => {
            answers.push((await agent.request('session/request_permission', {
               sessionId: SESSION, toolCall: { toolCallId: 't', title: 'ls' }, options: KIRO_OPTIONS,
            }) as any).result.outcome);
            return { stopReason: 'end_turn' };
         });
      }
      await driver.execute('one', { onToolCall: async () => 'approve' });
      await driver.execute('two', { onToolCall: async () => 'deny' });
      expect(answers).toEqual([
         { outcome: 'selected', optionId: 'accept' },
         { outcome: 'selected', optionId: 'reject' },
      ]);
   });

   /** The recorded Kiro shapes: the stream names the command; the request has an id, a status and a title. */
   const STREAM_RAW = { command: 'ls -la', cwd: '/work', run_in_background: false };
   const REQUEST = {
      sessionId: SESSION,
      toolCall:  { toolCallId: 'run_command_toolu_01', status: 'pending', title: 'ls -la' },
      options:   KIRO_OPTIONS,
      _meta:     { kiro: { toolId: 'run_command', command: 'ls -la', consentRound: 1 } },
   };

   async function reportFor(withStream: boolean): Promise<ToolCallReport> {
      const { driver, agents } = makeKiro();
      const agent = agents[0];
      agent.respond('session/prompt', async () => {
         if (withStream) {
            await agent.notify('session/update', {
               sessionId: SESSION,
               update: {
                  sessionUpdate: 'tool_call', toolCallId: 'run_command_toolu_01', title: 'Run Command',
                  kind: 'execute', status: 'pending', rawInput: STREAM_RAW, _meta: { kiro: { toolOrigin: 'default' } },
               },
            });
         }
         await agent.request('session/request_permission', REQUEST);
         return { stopReason: 'end_turn' };
      });
      const seen: ToolCallReport[] = [];
      await driver.execute('go', { onToolCall: async report => { seen.push(report); return 'deny'; } });
      return seen[0];
   }

   it('the command comes from the stream by id, and the title is display only', async () => {
      expect(await reportFor(true)).toStrictEqual({
         id: 'run_command_toolu_01', kind: 'execute', title: 'ls -la', command: 'ls -la',
         rawInput: STREAM_RAW,
      });
   });

   it('[H] without the stream record the request alone has no command, whatever its title or _meta says', async () => {
      expect(await reportFor(false)).toStrictEqual({
         id: 'run_command_toolu_01', kind: 'other', title: 'ls -la',
      });
   });
});


describe('Kiro diff blocks', () => {
   const REPLACE = { path: '/r/a.ts', oldStr: 'one', newStr: 'two' };
   const WRITE   = { path: '/r/new.ts', text: 'hello' };
   const via     = (toolId: unknown) => ({ kiro: { toolId } });

   /** The empty block Kiro v3 sends on the update just before its request. */
   const EMPTY = { type: 'diff', path: '', oldText: '', newText: '' };

   /**
    * The report for one edit in the recorded Kiro v3 flow: the stream announces the call with its raw
    * input, an update brings the empty block, and the request holds the tool id in its top-level
    * `_meta`. `fields` changes what the stream announces.
    */
   async function reportOf(
      rawInput: unknown, meta: unknown, fields: object = {}, title = 'Replace in File',
   ): Promise<ToolCallReport> {
      const { driver, agents } = makeKiro();
      const { reports } = await playTurn(driver, agents[0], async ({ call, update, ask }) => {
         await call({
            toolCallId: 'edit_toolu_01', title: 'Edit', kind: 'edit', status: 'pending',
            locations: [{ path: '/r/a.ts' }], rawInput, _meta: { kiro: { toolOrigin: 'default' } }, ...fields,
         });
         await update({ toolCallId: 'edit_toolu_01', status: 'pending', content: [EMPTY] });
         const toolCall = { toolCallId: 'edit_toolu_01', status: 'pending', title };
         await ask(toolCall, KIRO_OPTIONS, meta);
      }, deny);
      return reports[0];
   }

   it('[H] a replace is shown as the replaced part', async () => {
      const report = await reportOf(REPLACE, via('str_replace'));
      expect(report.diffBlocks).toStrictEqual([{ path: '/r/a.ts', oldText: 'one', newText: 'two' }]);
   });

   it('a replace with replace_all gives the same single block', async () => {
      const report = await reportOf({ ...REPLACE, replace_all: true }, via('str_replace'));
      expect(report.diffBlocks).toStrictEqual([{ path: '/r/a.ts', oldText: 'one', newText: 'two' }]);
   });

   it('[H] a create is shown as new content with no old text', async () => {
      const report = await reportOf(WRITE, via('fs_write'));
      expect(report.diffBlocks).toStrictEqual([{ path: '/r/new.ts', oldText: null, newText: 'hello' }]);
   });

   it('[H] an append is shown as the added text, and the raw input still holds the text', async () => {
      const report = await reportOf({ path: '/r/a.ts', text: 'more' }, via('fs_append'));
      expect(report.diffBlocks).toStrictEqual([{ path: '/r/a.ts', oldText: null, newText: 'more' }]);
      expect(report.write).toBe('append');
      expect(report.appendJoin).toStrictEqual({ afterNewline: '\n', otherwise: '\n\n' });
      expect(report.rawInput).toEqual({ path: '/r/a.ts', text: 'more' });
   });

   it.each<[string, unknown]>([
      ['another tool id',           via('run_command')],
      ['a read tool id',            via('fs_read')],
      ['a tool id in another case', via('Str_Replace')],
      ['an empty tool id',          via('')],
      ['a number as the tool id',   via(42)],
      ['a number as _meta',         42],
      ['null as _meta',             null],
      ['no tool id',                { kiro: {} }],
      ['no kiro entry',             { other: {} }],
      ['no _meta at all',           undefined],
   ])('[H] with %s there is no block', async (_label, meta) => {
      expect(await reportOf(REPLACE, meta)).not.toHaveProperty('diffBlocks');
   });

   it('[H] a tool id found only on the stream and not in the request gives no block', async () => {
      const report = await reportOf(REPLACE, undefined, { _meta: via('str_replace') });
      expect(report).not.toHaveProperty('diffBlocks');
   });

   it.each<[string, string, unknown]>([
      ['a replace with no path',               'str_replace', { oldStr: 'o', newStr: 'n' }],
      ['a replace with an empty path',         'str_replace', { ...REPLACE, path: '' }],
      ['a replace with a space-only path',     'str_replace', { ...REPLACE, path: '  ' }],
      ['a replace with a number as the path',  'str_replace', { ...REPLACE, path: 42 }],
      ['a replace with no old text',           'str_replace', { path: '/r/a.ts', newStr: 'n' }],
      ['a replace with no new text',           'str_replace', { path: '/r/a.ts', oldStr: 'o' }],
      ['a replace with a number as old text',  'str_replace', { ...REPLACE, oldStr: 42 }],
      ['a replace with a number as new text',  'str_replace', { ...REPLACE, newStr: 42 }],
      ['a replace with null as old text',      'str_replace', { ...REPLACE, oldStr: null }],
      ['a replace with an object as new text', 'str_replace', { ...REPLACE, newStr: {} }],
      ['a write with no path',                 'fs_write',    { text: 't' }],
      ['a write with an empty path',           'fs_write',    { ...WRITE, path: '' }],
      ['a write with a space-only path',       'fs_write',    { ...WRITE, path: '  ' }],
      ['a write with a number as the path',    'fs_write',    { ...WRITE, path: 42 }],
      ['a write with no text',                 'fs_write',    { path: '/r/new.ts' }],
      ['a write with a number as text',        'fs_write',    { ...WRITE, text: 42 }],
      ['a write with null as text',            'fs_write',    { ...WRITE, text: null }],
   ])('[H] %s gives no block', async (_label, toolId, rawInput) => {
      expect(await reportOf(rawInput, via(toolId))).not.toHaveProperty('diffBlocks');
   });

   const NOT_OBJECTS: Array<[string, unknown]> = [
      ['a string', '/r/a.ts'], ['null', null], ['an array', ['/r/a.ts']], ['absent', undefined],
   ];
   const NOT_OBJECT_ROWS = ['str_replace', 'fs_write', 'fs_append'].flatMap(toolId =>
      NOT_OBJECTS.map(([label, rawInput]): [string, string, unknown] => [toolId, label, rawInput]));

   it.each(NOT_OBJECT_ROWS)(
      '[H] %s with a raw input that is %s gives no block',
      async (toolId, _label, rawInput) => {
         expect(await reportOf(rawInput, via(toolId))).not.toHaveProperty('diffBlocks');
      },
   );

   it.each<[string, string, unknown, object]>([
      ['an empty new text on a replace', 'str_replace', { ...REPLACE, newStr: '' },
         { path: '/r/a.ts', oldText: 'one', newText: '' }],
      ['an empty old text on a replace', 'str_replace', { ...REPLACE, oldStr: '' },
         { path: '/r/a.ts', oldText: '', newText: 'two' }],
      ['an empty text on a write',       'fs_write',    { ...WRITE, text: '' },
         { path: '/r/new.ts', oldText: null, newText: '' }],
   ])('%s is valid', async (_label, toolId, rawInput, expected) => {
      expect((await reportOf(rawInput, via(toolId))).diffBlocks).toStrictEqual([expected]);
   });

   it.each<[unknown, unknown]>([
      [undefined, undefined], [null, null], [42, 42], ['text', 'text'], [[], []],
      [REPLACE, { kiro: null }], [REPLACE, { kiro: 7 }], [REPLACE, { kiro: { toolId: ['str_replace'] } }],
   ])(
      '[H] the mapping gives nothing and does not throw for raw input %j and _meta %j',
      (rawInput, meta) => {
         expect(kiroDiffBlocks(rawInput, meta)).toBeUndefined();
      },
   );

   it('[H] the recorded v3 edit: the mapping makes the block and the empty block leaves no trace', async () => {
      const rawInput = { ...REPLACE, replace_all: false };
      expect(await reportOf(rawInput, via('str_replace'))).toStrictEqual({
         id: 'edit_toolu_01', kind: 'edit', title: 'Replace in File', paths: ['/r/a.ts'], rawInput,
         diffBlocks: [{ path: '/r/a.ts', oldText: 'one', newText: 'two' }], write: 'replace',
      });
   });

   it('the recorded v2 edit: the agent\'s own block is reported, not the mapped one', async () => {
      const { driver, agents } = makeKiro();
      const real = { type: 'diff', path: '/r/sample.txt', oldText: 'line two', newText: 'line two changed' };
      const { reports } = await playTurn(driver, agents[0], async ({ call, ask }) => {
         await call({
            toolCallId: 'v2-edit', kind: 'edit', title: 'Editing sample.txt', status: 'pending',
            locations: [{ path: 'sample.txt', line: 2 }], content: [real],
            rawInput: { path: '/r/sample.txt', oldStr: 'NOT-THIS-OLD', newStr: 'NOT-THIS-NEW' },
         });
         await ask({ toolCallId: 'v2-edit', title: 'Editing sample.txt' }, KIRO_OPTIONS, via('str_replace'));
      }, deny);
      expect(reports[0].diffBlocks).toStrictEqual([
         { path: '/r/sample.txt', oldText: 'line two', newText: 'line two changed' },
      ]);
   });

   it('[H] the tool id only picks the write and the blocks: the rest of the report is unchanged', async () => {
      const rawInput = { command: 'rm -rf x' };
      const replace  = await reportOf(rawInput, via('str_replace'));
      const other    = await reportOf(rawInput, via('run_command'));
      const { write, ...rest } = replace;
      expect(replace).not.toHaveProperty('diffBlocks');
      expect(write).toBe('replace');
      expect(other).not.toHaveProperty('write');
      expect(rest).toStrictEqual(other);
   });

   it('[H] a write tool id with no stream record gives the write, no block and no other new key', async () => {
      const { driver, agents } = makeKiro();
      const { reports } = await playTurn(driver, agents[0], async ({ ask }) => {
         await ask({ toolCallId: 'w1', status: 'pending', title: 'Write File' }, KIRO_OPTIONS, via('fs_write'));
      }, deny);
      expect(reports).toStrictEqual([{ id: 'w1', kind: 'other', title: 'Write File', write: 'whole' }]);
   });

   it('[H] the empty block sent before the ask leaves no trace', async () => {
      const { driver, agents } = makeKiro();
      const { reports } = await playTurn(driver, agents[0], async ({ call, update, ask }) => {
         await call({ toolCallId: 'k1', kind: 'edit', locations: [{ path: '/r/a.ts' }] });
         await update({ toolCallId: 'k1', status: 'pending', content: [EMPTY] });
         await ask({ toolCallId: 'k1' }, KIRO_OPTIONS);
      }, deny);
      expect(reports[0].paths).toEqual(['/r/a.ts']);
      expect(reports[0]).not.toHaveProperty('diff');
      expect(reports[0]).not.toHaveProperty('diffBlocks');
   });

   it('[H] a blank block does not replace earlier content', async () => {
      const { driver, agents } = makeKiro();
      const real = { type: 'diff', path: '/r/a.ts', oldText: 'one', newText: 'two' };
      const { reports } = await playTurn(driver, agents[0], async ({ call, update, ask }) => {
         await call({ toolCallId: 'k1', kind: 'edit', content: [real] });
         await update({ toolCallId: 'k1', content: [EMPTY] });
         await ask({ toolCallId: 'k1' }, KIRO_OPTIONS);
      }, deny);
      expect(reports[0].diffBlocks).toStrictEqual([{ path: '/r/a.ts', oldText: 'one', newText: 'two' }]);
   });

   it('[H] a mapped block is display only: nothing governance reads changes', async () => {
      const mapped = await reportOf(REPLACE, via('str_replace'));
      const plain  = await reportOf(REPLACE, via('run_command'));
      const { diffBlocks, write, ...rest } = mapped;
      expect(diffBlocks).toHaveLength(1);
      expect(write).toBe('replace');
      expect(rest).toStrictEqual(plain);
      expect(evaluateToolCall(ASK_BY_DEFAULT, mapped))
         .toStrictEqual(evaluateToolCall(ASK_BY_DEFAULT, plain));
   });

   it('[H] a v3 edit with no locations is still denied as missing paths', async () => {
      const report = await reportOf(REPLACE, via('str_replace'), { locations: undefined });
      expect(report.diffBlocks).toHaveLength(1);
      expect(report).not.toHaveProperty('paths');
      expect(evaluateToolCall(APPROVE_BY_DEFAULT, report))
         .toMatchObject({ action: 'deny', reason: 'missing_paths' });
   });

   const APPEND = { path: '/r/a.ts', text: 'more' };
   const JOIN   = { afterNewline: '\n', otherwise: '\n\n' };
   /** Raw input that holds every key a write could be read from. */
   const EVERY_KEY = { path: '/r/a.ts', oldStr: 'one', newStr: 'two', text: 'more' };

   it.each<[string, unknown, object, string | undefined]>([
      ['a replace tool id',                       via('str_replace'),   {},                          'replace'],
      ['a write tool id',                         via('fs_write'),      {},                          'whole'],
      ['an append tool id',                       via('fs_append'),     {},                          'append'],
      ['another tool id',                         via('run_command'),   {},                          undefined],
      ['a read tool id',                          via('fs_read'),       {},                          undefined],
      ['a replace tool id in another case',       via('Str_Replace'),   {},                          undefined],
      ['an append tool id in capitals',           via('FS_APPEND'),     {},                          undefined],
      ['an append tool id with a space before',   via(' fs_append'),    {},                          undefined],
      ['an append tool id with a space after',    via('fs_append '),    {},                          undefined],
      ['an empty tool id',                        via(''),              {},                          undefined],
      ['a number as the tool id',                 via(42),              {},                          undefined],
      ['null as the tool id',                     via(null),            {},                          undefined],
      ['a list as the tool id',                   via(['fs_append']),   {},                          undefined],
      ['null as the kiro entry',                  { kiro: null },       {},                          undefined],
      ['no tool id',                              { kiro: {} },         {},                          undefined],
      ['no kiro entry',                           { other: {} },        {},                          undefined],
      ['no _meta at all',                         undefined,            {},                          undefined],
      ['a tool id found only on the stream',      undefined,            { _meta: via('fs_append') }, undefined],
   ])('[H] with %s the report\'s write comes from the request\'s tool id alone',
      async (_label, meta, fields, write) => {
         const report = await reportOf(EVERY_KEY, meta, fields);
         expect(report.write).toBe(write);
         expect('write' in report).toBe(undefined !== write);
         expect('appendJoin' in report).toBe('append' === write);
      },
   );

   it('[H] an append has Kiro\'s join', async () => {
      expect((await reportOf(EVERY_KEY, via('fs_append'))).appendJoin).toStrictEqual(JOIN);
      expect(KIRO_APPEND_JOIN).toStrictEqual(JOIN);
   });

   it.each(['str_replace', 'fs_write'])('[H] a call with the tool id %s has no join', async toolId => {
      expect(await reportOf(EVERY_KEY, via(toolId))).not.toHaveProperty('appendJoin');
   });

   it('[H] the join of an append is Kiro\'s, whatever the raw input holds', async () => {
      const rawInput = { ...APPEND, write: 'replace', appendJoin: { afterNewline: 'x', otherwise: 'y' } };
      const report   = await reportOf(rawInput, via('fs_append'));
      expect(report.write).toBe('append');
      expect(report.appendJoin).toStrictEqual(JOIN);
   });

   it.each<[string, unknown]>([
      ['text',                                     'more'],
      ['an empty text',                            ''],
      ['text with line breaks and a final newline', 'a\r\nb\n'],
   ])('[H] an append of %s is shown as the added text, unchanged, with no old text', async (_label, text) => {
      const report = await reportOf({ path: '/r/a.ts', text }, via('fs_append'));
      expect(report.diffBlocks).toStrictEqual([{ path: '/r/a.ts', oldText: null, newText: text }]);
   });

   it('an extra key of an append\'s raw input is not in its block', async () => {
      const report = await reportOf({ ...APPEND, oldStr: 'o', extra: 'x' }, via('fs_append'));
      expect(report.diffBlocks).toStrictEqual([{ path: '/r/a.ts', oldText: null, newText: 'more' }]);
   });

   it.each<[string, unknown]>([
      ['no path',               { text: 'more' }],
      ['an empty path',         { ...APPEND, path: '' }],
      ['a space-only path',     { ...APPEND, path: '  ' }],
      ['a number as the path',  { ...APPEND, path: 42 }],
      ['no text',               { path: '/r/a.ts' }],
      ['a number as text',      { ...APPEND, text: 42 }],
      ['null as text',          { ...APPEND, text: null }],
      ['a string as raw input', '/r/a.ts'],
      ['null as raw input',     null],
      ['a list as raw input',   ['/r/a.ts']],
      ['no raw input',          undefined],
   ])('[H] an append with %s gives no block, and the write and the join stay', async (_label, rawInput) => {
      const report = await reportOf(rawInput, via('fs_append'));
      expect(report).not.toHaveProperty('diffBlocks');
      expect(report.write).toBe('append');
      expect(report.appendJoin).toStrictEqual(JOIN);
   });

   it('[H] the recorded append flow: the added text is the block, with the write and the join', async () => {
      const { driver, agents } = makeKiro();
      const rawInput = { path: '/r/a.ts', text: 'appended line' };
      const consent  = { capability: 'fs_write', resource: 'a.ts', askType: 'implicit', workspaceRoot: '/r' };
      const { reports } = await playTurn(driver, agents[0], async ({ call, update, ask }) => {
         await call({
            toolCallId: 'append_toolu_01', title: 'Append to File', kind: 'edit', status: 'pending',
            locations: [{ path: '/r/a.ts' }], rawInput: { path: '/r/a.ts' },
            _meta: { kiro: { toolOrigin: 'default' } },
         });
         await update({ toolCallId: 'append_toolu_01', status: 'pending', rawInput, content: [EMPTY] });
         const toolCall = { toolCallId: 'append_toolu_01', status: 'pending', title: 'Append to File' };
         await ask(toolCall, KIRO_OPTIONS, { kiro: { toolId: 'fs_append', consent } });
      }, deny);
      expect(reports).toStrictEqual([{
         id: 'append_toolu_01', kind: 'edit', title: 'Append to File', paths: ['/r/a.ts'], rawInput,
         diffBlocks: [{ path: '/r/a.ts', oldText: null, newText: 'appended line' }],
         write: 'append', appendJoin: JOIN,
      }]);
   });

   it('[H] the recorded v3 create reports the whole-file write and its block', async () => {
      const report = await reportOf(WRITE, via('fs_write'), { locations: [{ path: '/r/new.ts' }] }, 'Write File');
      expect(report).toStrictEqual({
         id: 'edit_toolu_01', kind: 'edit', title: 'Write File', paths: ['/r/new.ts'], rawInput: WRITE,
         diffBlocks: [{ path: '/r/new.ts', oldText: null, newText: 'hello' }], write: 'whole',
      });
   });

   /** The recorded v2 shape: the agent's own block, and a request that names its tool. */
   async function v2Report(toolId: string, rawInput: unknown): Promise<ToolCallReport> {
      const { driver, agents } = makeKiro();
      const own = { type: 'diff', path: '/r/sample.txt', oldText: 'line two', newText: 'line two changed' };
      const { reports } = await playTurn(driver, agents[0], async ({ call, ask }) => {
         await call({
            toolCallId: 'v2-edit', kind: 'edit', title: 'Editing sample.txt', status: 'pending',
            locations: [{ path: '/r/sample.txt', line: 2 }], content: [own], rawInput,
         });
         await ask({ toolCallId: 'v2-edit', title: 'Editing sample.txt' }, KIRO_OPTIONS, via(toolId));
      }, deny);
      return reports[0];
   }

   it('[H] the recorded v2 replace reports the agent\'s own block and the write', async () => {
      const report = await v2Report('str_replace', { path: '/r/sample.txt', oldStr: 'x', newStr: 'y' });
      expect(report.diffBlocks).toStrictEqual([
         { path: '/r/sample.txt', oldText: 'line two', newText: 'line two changed' },
      ]);
      expect(report.write).toBe('replace');
   });

   it('[H] a v2 append reports the mapped block, not the agent\'s own, and the write', async () => {
      const report = await v2Report('fs_append', { path: '/r/sample.txt', text: 'more' });
      expect(report.diffBlocks).toStrictEqual([{ path: '/r/sample.txt', oldText: null, newText: 'more' }]);
      expect(report.write).toBe('append');
      expect(report.diff).toBe('--- /r/sample.txt\nline two\n+++ /r/sample.txt\nline two changed');
   });

   it.each<[string, string, unknown, unknown, string | undefined]>([
      ['a replace tool id on a call titled as an append', 'Append to File', APPEND, via('str_replace'), 'replace'],
      ['no tool id on a call titled as a write',          'Write File',     APPEND, undefined,         undefined],
      ['a write tool id and raw input that names an append and a join', 'Write File',
         { ...APPEND, write: 'append', appendJoin: JOIN }, via('fs_write'), 'whole'],
      ['another tool id on a call titled as an append',   'Append to File', APPEND, via('run_command'), undefined],
   ])('[H] with %s nothing the agent wrote picks the write', async (_label, title, rawInput, meta, write) => {
      const report = await reportOf(rawInput, meta, {}, title);
      expect(report.write).toBe(write);
      expect(report).not.toHaveProperty('appendJoin');
   });

   it('an append tool id with no stream record gives the write and the join, and nothing else', async () => {
      const { driver, agents } = makeKiro();
      const { reports } = await playTurn(driver, agents[0], async ({ ask }) => {
         const toolCall = { toolCallId: 'a1', status: 'pending', title: 'Append to File' };
         await ask(toolCall, KIRO_OPTIONS, via('fs_append'));
      }, deny);
      expect(reports).toStrictEqual([
         { id: 'a1', kind: 'other', title: 'Append to File', write: 'append', appendJoin: JOIN },
      ]);
   });

   it.each<[string, unknown]>([
      ['a number', 42], ['null', null], ['a string', 'fs_append'], ['a list', ['fs_append']],
      ['true', true], ['an empty object', {}], ['absent', undefined],
   ])('[H] the write method gives nothing and does not throw for _meta that is %s', (_label, meta) => {
      expect(kiroWrite(EVERY_KEY, meta)).toBeUndefined();
   });

   it.each<[string, unknown]>([
      ['absent', undefined], ['null', null], ['a number', 42], ['a string', 'text'], ['a list', []],
      ['one that names another write and a join', { write: 'replace', appendJoin: { afterNewline: 'x' } }],
   ])('[H] the write method does not read the raw input: %s', (_label, rawInput) => {
      expect(kiroWrite(rawInput, via('fs_append'))).toStrictEqual({ write: 'append', appendJoin: JOIN });
   });

   it('[H] an append\'s block, write and join are display only: the rest of the report is unchanged', async () => {
      const appended = await reportOf(APPEND, via('fs_append'));
      const plain    = await reportOf(APPEND, via('run_command'));
      const { diffBlocks, write, appendJoin, ...rest } = appended;
      expect(diffBlocks).toHaveLength(1);
      expect(write).toBe('append');
      expect(appendJoin).toStrictEqual(JOIN);
      expect(rest).toStrictEqual(plain);
   });

   it.each<[string, GovernanceConfig]>([
      ['default ask', ASK_BY_DEFAULT], ['default approve', APPROVE_BY_DEFAULT],
   ])('[H] an append\'s block, write and join change no decision under %s', async (_label, config) => {
      const appended = await reportOf(APPEND, via('fs_append'));
      const plain    = await reportOf(APPEND, via('run_command'));
      expect(evaluateToolCall(config, appended)).toStrictEqual(evaluateToolCall(config, plain));
   });

   it('[H] a v3 append with no locations is still denied as missing paths', async () => {
      const report = await reportOf(APPEND, via('fs_append'), { locations: undefined });
      expect(report.diffBlocks).toHaveLength(1);
      expect(report).not.toHaveProperty('paths');
      expect(evaluateToolCall(APPROVE_BY_DEFAULT, report))
         .toMatchObject({ action: 'deny', reason: 'missing_paths' });
   });
});
