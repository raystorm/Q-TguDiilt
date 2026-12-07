import { describe, it, expect, vi } from 'vitest';
import type { ToolCallUpdate } from '@agentclientprotocol/sdk';
import { evaluateToolCall } from '../../../governance/engine.js';
import type { GovernanceConfig } from '../../../governance/types.js';
import type { DiffBlock } from '../../governed-driver.js';
import { createToolCallTable } from '../permissions.js';
import type { AcpPolicy } from '../types.js';
import { createDiagnostics, makeDriver } from './acp-driver.helpers.js';
import {
   APPROVE_BY_DEFAULT, ASK_BY_DEFAULT, approve, playTurn, runTurn,
} from './permissions.helpers.js';

/** A diff as the agent sends it, and as the report keeps it. */
const entry = (path: string, oldText: string | null, newText: string) =>
   ({ type: 'diff', path, oldText, newText });
const block = (path: string, oldText: string | null, newText: string): DiffBlock =>
   ({ path, oldText, newText });

/** The empty block Kiro v3 sends on the update just before its request. */
const BLANK = entry('', '', '');

const ONE_ENTRY = entry('/r/a.ts', 'one', 'two');
const ONE_BLOCK = block('/r/a.ts', 'one', 'two');
/** What governance reads for `ONE_ENTRY`: the flattened text. */
const ONE_DIFF  = '--- /r/a.ts\none\n+++ /r/a.ts\ntwo';

const MAPPED    = block('/r/m.ts', 'old', 'new');
const RAW_INPUT = { path: '/r/m.ts', oldStr: 'old', newStr: 'new' };

/** A mapping that returns `result` and keeps its calls. */
const mappingOf = (result: unknown) =>
   vi.fn((_rawInput: unknown, _meta: unknown): unknown => result);

/** Paths that say nothing. `undefined` means the block has no path at all. */
const BLANK_PATHS: Array<[string, unknown]> = [
   ['an empty path', ''], ['a space-only path', '   '], ['tabs and a newline', '\t\n'],
   ['no path', undefined], ['a null path', null], ['a number as the path', 42],
];

const withPath = (path: unknown) =>
   ({ type: 'diff', ...(undefined === path ? {} : { path }), oldText: 'x', newText: 'y' });

/** An update as an agent could send it, before anything has filtered it. */
const raw = (fields: object) => fields as unknown as ToolCallUpdate;

describe('diff blocks: a blank block is no content', () => {
   it('[H] the empty block an agent sends before its ask leaves no trace', async () => {
      const { reports } = await runTurn(async ({ call, update, ask }) => {
         await call({ toolCallId: 'e', kind: 'edit', locations: [{ path: '/r/a.ts' }] });
         await update({ toolCallId: 'e', status: 'pending', content: [BLANK] });
         await ask({ toolCallId: 'e' });
      });
      expect(reports[0].paths).toEqual(['/r/a.ts']);
      expect(reports[0]).not.toHaveProperty('diff');
      expect(reports[0]).not.toHaveProperty('diffBlocks');
      expect(JSON.stringify(reports[0])).not.toContain('--- ');
   });

   it('[H] a blank block does not replace earlier content', async () => {
      const { reports } = await runTurn(async ({ call, update, ask }) => {
         await call({ toolCallId: 'e', kind: 'edit', content: [ONE_ENTRY] });
         await update({ toolCallId: 'e', content: [BLANK] });
         await ask({ toolCallId: 'e' });
      });
      expect(reports[0].diffBlocks).toStrictEqual([ONE_BLOCK]);
      expect(reports[0].diff).toBe(ONE_DIFF);
   });

   it.each(BLANK_PATHS)(
      '[H] a block with %s is dropped and the call is still reported',
      async (_label, path) => {
         const { reports } = await runTurn(async ({ call, ask }) => {
            await call({
               toolCallId: 'e', kind: 'edit', locations: [{ path: '/r/a.ts' }], content: [withPath(path)],
            });
            await ask({ toolCallId: 'e' });
         });
         expect(reports).toHaveLength(1);
         expect(reports[0].paths).toEqual(['/r/a.ts']);
         expect(reports[0]).not.toHaveProperty('diff');
         expect(reports[0]).not.toHaveProperty('diffBlocks');
      },
   );

   it.each(BLANK_PATHS)(
      'a block with %s, handed to the table as it is, is dropped',
      (_label, path) => {
         const table = createToolCallTable();
         table.note(raw({
            toolCallId: 't', kind: 'edit', locations: [{ path: '/r/a.ts' }], content: [withPath(path)],
         }), true);
         const report = table.report(raw({ toolCallId: 't' }));
         expect(report.paths).toEqual(['/r/a.ts']);
         expect(report).not.toHaveProperty('diff');
         expect(report).not.toHaveProperty('diffBlocks');
      },
   );

   it.each<[string, unknown]>([['null', null], ['a string', 'text'], ['a number', 7]])(
      'an entry that is %s is dropped and the real block stays',
      (_label, value) => {
         const table = createToolCallTable();
         table.note(raw({ toolCallId: 't', kind: 'edit', content: [value, ONE_ENTRY] }), true);
         expect(table.report(raw({ toolCallId: 't' })).diffBlocks).toStrictEqual([ONE_BLOCK]);
      },
   );

   it('blank blocks between real ones are dropped and the real ones keep their order', async () => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({
            toolCallId: 'e', kind: 'edit', content: [BLANK, ONE_ENTRY, BLANK, entry('/r/b.ts', 'b1', 'b2')],
         });
         await ask({ toolCallId: 'e' });
      });
      expect(reports[0].diffBlocks).toStrictEqual([ONE_BLOCK, block('/r/b.ts', 'b1', 'b2')]);
   });

   it('a later update with a real block still replaces the earlier blocks', async () => {
      const { reports } = await runTurn(async ({ call, update, ask }) => {
         await call({ toolCallId: 'e', kind: 'edit', content: [entry('/r/x.ts', 'x1', 'x2')] });
         await update({ toolCallId: 'e', content: [entry('/r/y.ts', 'y1', 'y2')] });
         await ask({ toolCallId: 'e' });
      });
      expect(reports[0].diffBlocks).toStrictEqual([block('/r/y.ts', 'y1', 'y2')]);
   });

   it('the rest of an update that carries a blank block still merges', async () => {
      const { reports } = await runTurn(async ({ call, update, ask }) => {
         await call({
            toolCallId: 'e', kind: 'other', title: 'Old title', locations: [{ path: '/r/old.ts' }],
         });
         await update({
            toolCallId: 'e', kind: 'edit', title: 'New title', locations: [{ path: '/r/new.ts' }],
            content: [BLANK],
         });
         await ask({ toolCallId: 'e' });
      });
      expect(reports[0]).toMatchObject({ kind: 'edit', title: 'New title', paths: ['/r/new.ts'] });
   });

   it('a blank block in the request\'s own content does not replace the record\'s block', async () => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'e', kind: 'edit', content: [ONE_ENTRY] });
         await ask({ toolCallId: 'e', content: [BLANK] });
      });
      expect(reports[0].diffBlocks).toStrictEqual([ONE_BLOCK]);
   });

   it('a blank block in the request\'s own content, with no record, gives no blocks', async () => {
      const { reports } = await runTurn(async ({ ask }) => {
         await ask({ toolCallId: 'e', kind: 'edit', content: [BLANK] });
      });
      expect(reports[0]).not.toHaveProperty('diff');
      expect(reports[0]).not.toHaveProperty('diffBlocks');
   });
});

describe('diff blocks: the report keeps the agent\'s blocks', () => {
   it('[H] a block is kept as given and the flattened text is unchanged', async () => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'e', kind: 'edit', content: [ONE_ENTRY] });
         await ask({ toolCallId: 'e' });
      });
      expect(reports[0].diffBlocks).toStrictEqual([ONE_BLOCK]);
      expect(reports[0].diff).toBe(ONE_DIFF);
   });

   it('[H] a call with no diff block has neither a diff nor blocks', async () => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'x', kind: 'execute', rawInput: { command: 'ls' } });
         await ask({ toolCallId: 'x' });
         await call({ toolCallId: 'e', kind: 'edit', locations: [{ path: '/r/a.ts' }] });
         await ask({ toolCallId: 'e' });
      });
      for (const report of reports) {
         expect(report).not.toHaveProperty('diff');
         expect(report).not.toHaveProperty('diffBlocks');
      }
   });

   it('several blocks keep their order, and the same file may repeat', async () => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({
            toolCallId: 'e', kind: 'edit',
            content: [
               entry('/r/a.ts', 'a1', 'a2'), entry('/r/b.ts', 'b1', 'b2'), entry('/r/a.ts', 'a3', 'a4'),
            ],
         });
         await ask({ toolCallId: 'e' });
      });
      expect(reports[0].diffBlocks).toStrictEqual([
         block('/r/a.ts', 'a1', 'a2'), block('/r/b.ts', 'b1', 'b2'), block('/r/a.ts', 'a3', 'a4'),
      ]);
   });

   it.each<[string, string | null | undefined, string | null]>([
      ['text',                       'one',     'one'],
      ['an empty string (not null)', '',        ''],
      ['null',                       null,      null],
      ['nothing',                    undefined, null],
   ])('an old text of %s is reported as the block\'s old text', async (_label, oldText, expected) => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         const old = undefined === oldText ? {} : { oldText };
         await call({
            toolCallId: 'e', kind: 'edit', content: [{ type: 'diff', path: '/r/a.ts', ...old, newText: 'n' }],
         });
         await ask({ toolCallId: 'e' });
      });
      expect(reports[0].diffBlocks).toStrictEqual([block('/r/a.ts', expected, 'n')]);
   });

   it.each<[string, string]>([
      ['CRLF line ends',  'a\r\nb\r\n'],
      ['tabs',            '\ta\tb\t'],
      ['trailing spaces', 'a  \nb   '],
      ['backticks',       '```ts\nx\n````'],
      ['a bidi mark',     'a\u202eb'],
      ['1 MB of text',    'x'.repeat(1024 * 1024)],
   ])('[H] %s are never trimmed or cut', async (_label, text) => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'e', kind: 'edit', content: [entry('/r/a.ts', text, text)] });
         await ask({ toolCallId: 'e' });
      });
      expect(reports[0].diffBlocks?.[0].oldText).toBe(text);
      expect(reports[0].diffBlocks?.[0].newText).toBe(text);
   });

   it('only path, old text and new text are kept of an agent\'s block', async () => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({
            toolCallId: 'e', kind: 'edit', content: [{ ...ONE_ENTRY, _meta: { x: 1 }, extra: 'e' }],
         });
         await ask({ toolCallId: 'e' });
      });
      expect(reports[0].diffBlocks).toStrictEqual([ONE_BLOCK]);
   });

   it('only diff entries are blocks', async () => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({
            toolCallId: 'e', kind: 'edit',
            content: [
               { type: 'content', content: { type: 'text', text: 'hello' } },
               { type: 'terminal', terminalId: 't1' },
               ONE_ENTRY,
               { type: 'content', content: { type: 'text', text: 'bye' } },
            ],
         });
         await ask({ toolCallId: 'e' });
      });
      expect(reports[0].diffBlocks).toStrictEqual([ONE_BLOCK]);
   });

   it('a record is used once: the next call starts without its blocks', async () => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'c1', kind: 'edit', content: [ONE_ENTRY] });
         await ask({ toolCallId: 'c1' });
         await call({ toolCallId: 'c2', kind: 'edit', locations: [{ path: '/r/b.ts' }] });
         await ask({ toolCallId: 'c2' });
      });
      expect(reports[0].diffBlocks).toStrictEqual([ONE_BLOCK]);
      expect(reports[1]).not.toHaveProperty('diffBlocks');
   });

   it('a call announced again after its ask starts afresh', async () => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'c1', kind: 'edit', content: [ONE_ENTRY] });
         await ask({ toolCallId: 'c1' });
         await call({ toolCallId: 'c1', kind: 'edit', locations: [{ path: '/r/b.ts' }] });
         await ask({ toolCallId: 'c1' });
      });
      expect(reports[1]).not.toHaveProperty('diffBlocks');
      expect(reports[1].paths).toEqual(['/r/b.ts']);
   });
});

describe('diff blocks: the policy\'s mapping', () => {
   it('[H] the agent\'s block wins and the mapping is not called', async () => {
      const mapping = mappingOf([MAPPED]);
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'e', kind: 'edit', content: [ONE_ENTRY], rawInput: RAW_INPUT });
         await ask({ toolCallId: 'e' });
      }, approve, { diffBlocksOf: mapping });
      expect(reports[0].diffBlocks).toStrictEqual([ONE_BLOCK]);
      expect(mapping).not.toHaveBeenCalled();
   });

   it('with no block at all, the report has what the mapping returned', async () => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'e', kind: 'edit', rawInput: RAW_INPUT });
         await ask({ toolCallId: 'e' });
      }, approve, { diffBlocksOf: mappingOf([MAPPED]) });
      expect(reports[0].diffBlocks).toStrictEqual([MAPPED]);
   });

   it('only blank blocks count as no block', async () => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'e', kind: 'edit', content: [BLANK], rawInput: RAW_INPUT });
         await ask({ toolCallId: 'e' });
      }, approve, { diffBlocksOf: mappingOf([MAPPED]) });
      expect(reports[0].diffBlocks).toStrictEqual([MAPPED]);
   });

   it('the mapping gets the stream\'s raw input and the request\'s own _meta, not the call\'s', async () => {
      const mapping = mappingOf(undefined);
      const meta    = { kiro: { toolId: 'str_replace' } };
      await runTurn(async ({ call, ask }) => {
         await call({
            toolCallId: 'e', kind: 'edit', rawInput: RAW_INPUT, _meta: { kiro: { toolId: 'on-the-stream' } },
         });
         await ask({ toolCallId: 'e', _meta: { kiro: { toolId: 'on-the-call' } } }, undefined, meta);
      }, approve, { diffBlocksOf: mapping });
      expect(mapping.mock.calls).toEqual([[RAW_INPUT, meta]]);
   });

   it('a request with no _meta gives the mapping nothing for it', async () => {
      const mapping = mappingOf(undefined);
      await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'e', kind: 'edit', rawInput: RAW_INPUT });
         await ask({ toolCallId: 'e' });
      }, approve, { diffBlocksOf: mapping });
      expect(mapping.mock.calls).toEqual([[RAW_INPUT, undefined]]);
   });

   const GOOD = { path: '/r/a.ts', oldText: 'a', newText: 'b' };
   const NO_OLD = { path: '/r/a.ts', newText: 'b' };

   it.each<[string, unknown, DiffBlock[] | undefined]>([
      ['a good block',                      [GOOD],                              [GOOD]],
      ['a block with no old text',          [NO_OLD],                            [{ ...GOOD, oldText: null }]],
      ['a block with a null old text',      [{ ...GOOD, oldText: null }],        [{ ...GOOD, oldText: null }]],
      ['a block with extra fields',         [{ ...GOOD, extra: 1 }],             [GOOD]],
      ['a block with an empty path',        [{ ...GOOD, path: '' }],             undefined],
      ['a block with a space-only path',    [{ ...GOOD, path: '  ' }],           undefined],
      ['a block with a number as new text', [{ ...GOOD, newText: 42 }],          undefined],
      ['a block with no new text',          [{ path: '/r/a.ts', oldText: 'a' }], undefined],
      ['a block with a number as old text', [{ ...GOOD, oldText: 42 }],          undefined],
      ['a block with a number as path',     [{ path: 7, newText: 'b' }],         undefined],
      ['a bad block and a good block',      [{ ...GOOD, path: '' }, GOOD],       [GOOD]],
      ['entries that are no objects',       [null, 'x', 7],                      undefined],
      ['a string',                          'text',                              undefined],
      ['a number',                          42,                                  undefined],
      ['null',                              null,                                undefined],
      ['one object, not a list',            { ...GOOD },                         undefined],
      ['undefined',                         undefined,                           undefined],
   ])('[H] a mapping that returns %s is checked', async (_label, mapped, blocks) => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'e', kind: 'edit', rawInput: RAW_INPUT });
         await ask({ toolCallId: 'e' });
      }, approve, { diffBlocksOf: mappingOf(mapped) });
      expect(reports[0].diffBlocks).toStrictEqual(blocks);
      expect('diffBlocks' in reports[0]).toBe(undefined !== blocks);
   });

   it('[H] a mapping that throws is no mapping, and nothing it says is logged or recorded', async () => {
      const canary      = 'CANARY-mapping-throws-4c1e';
      const diagnostics = createDiagnostics();
      const policy: AcpPolicy = { diffBlocksOf: () => { throw new Error(canary); } };
      const { driver, agents, logger } = makeDriver(1, undefined, policy, undefined, diagnostics);
      const { result, reports, scripted } = await playTurn(driver, agents[0], async ({ call, ask }) => {
         await call({
            toolCallId: 'e', kind: 'edit', locations: [{ path: '/r/a.ts' }], rawInput: RAW_INPUT,
         });
         return ask({ toolCallId: 'e' });
      });
      expect(reports).toHaveLength(1);
      expect(reports[0]).not.toHaveProperty('diffBlocks');
      expect(scripted.result.outcome).toEqual({ outcome: 'selected', optionId: 'allow' });
      const everything = [
         result, logger.debug.mock.calls, logger.info.mock.calls, logger.warn.mock.calls,
         logger.error.mock.calls, diagnostics.records,
      ];
      expect(JSON.stringify(everything)).not.toContain(canary);
   });

   it.each<[string, AcpPolicy | undefined]>([
      ['no policy', undefined], ['a policy with no mapping', {}],
   ])('with %s the reports are as they were', async (_label, policy) => {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({
            toolCallId: 'e', kind: 'edit', title: 'Edit a', locations: [{ path: '/r/a.ts' }],
            rawInput: RAW_INPUT,
         });
         await ask({ toolCallId: 'e' });
         await call({ toolCallId: 'f', kind: 'edit', title: 'Edit b', content: [ONE_ENTRY] });
         await ask({ toolCallId: 'f' });
      }, approve, policy);
      expect(reports[0]).toStrictEqual({
         id: 'e', kind: 'edit', title: 'Edit a', paths: ['/r/a.ts'], rawInput: RAW_INPUT,
      });
      expect(reports[1]).toStrictEqual({
         id: 'f', kind: 'edit', title: 'Edit b', paths: ['/r/a.ts'], diff: ONE_DIFF,
         diffBlocks: [ONE_BLOCK],
      });
   });
});

describe('diff blocks: governance sees what it saw before', () => {
   const OTHER   = block('/r/other.ts', 'old', 'new');
   const LOCATED = { locations: [{ path: '/r/a.ts' }] };

   /** The report for an edit with raw input and no content. `fields` adds to what the stream announces. */
   async function editReport(policy: AcpPolicy | undefined, fields: object = {}) {
      const { reports } = await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'g', kind: 'edit', title: 'Edit a', rawInput: RAW_INPUT, ...fields });
         await ask({ toolCallId: 'g' });
      }, approve, policy);
      return reports[0];
   }

   it('[H] a mapped block is display only: nothing governance reads changes', async () => {
      const plain  = await editReport(undefined, LOCATED);
      const mapped = await editReport({ diffBlocksOf: () => [OTHER] }, LOCATED);
      const { diffBlocks, ...rest } = mapped;
      expect(diffBlocks).toStrictEqual([OTHER]);
      expect(rest).toStrictEqual(plain);
      expect(evaluateToolCall(ASK_BY_DEFAULT, mapped))
         .toStrictEqual(evaluateToolCall(ASK_BY_DEFAULT, plain));
      expect(evaluateToolCall(ASK_BY_DEFAULT, mapped))
         .toMatchObject({ action: 'ask', details: { paths: ['/r/a.ts'] } });
   });

   it('[H] a mapped block gives an edit with no locations no path: governance still denies it', async () => {
      const mapped = await editReport({ diffBlocksOf: () => [OTHER] });
      expect(mapped.diffBlocks).toStrictEqual([OTHER]);
      expect(mapped).not.toHaveProperty('paths');
      expect(evaluateToolCall(APPROVE_BY_DEFAULT, mapped))
         .toMatchObject({ action: 'deny', reason: 'missing_paths' });
   });

   it('[H] dropping the blank block changes no decision: the default asks as before', async () => {
      const report = await editReport(undefined, { ...LOCATED, content: [BLANK] });
      expect(evaluateToolCall(ASK_BY_DEFAULT, report))
         .toStrictEqual({ action: 'ask', details: { paths: ['/r/a.ts'], rawInput: RAW_INPUT } });
   });

   it(
      '[H] dropping the blank block changes no decision: a rule that approves edits still approves',
      async () => {
         const config: GovernanceConfig = { rules: [{ kind: 'edit', action: 'approve' }], default: 'ask' };
         const report   = await editReport(undefined, { ...LOCATED, content: [BLANK] });
         const decision = evaluateToolCall(config, report);
         expect(decision.action).toBe('approve');
         expect(decision).not.toHaveProperty('details');
      },
   );

   it.each<[string, object, AcpPolicy | undefined, string | undefined]>([
      ['an agent\'s real block', { content: [ONE_ENTRY] }, undefined,                       ONE_DIFF],
      ['a blank block',          { content: [BLANK] },     undefined,                       undefined],
      ['a mapped block',         {},                       { diffBlocksOf: () => [OTHER] }, undefined],
   ])(
      'the ask carries the flattened diff for %s only when it is the agent\'s',
      async (_label, fields, policy, diff) => {
         const report  = await editReport(policy, { ...LOCATED, ...fields });
         const details = evaluateToolCall(ASK_BY_DEFAULT, report).details ?? {};
         expect(details.diff).toBe(diff);
         expect('diff' in details).toBe(undefined !== diff);
      },
   );
});
