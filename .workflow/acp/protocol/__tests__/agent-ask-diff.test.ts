import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
   createDiagnostics, fakeAgents,
} from '../../drivers/acp-driver-core/__tests__/acp-driver.helpers.js';
import { scriptFor } from '../../drivers/acp-driver-core/__tests__/permissions.helpers.js';
import { useTempDir, writeFile } from '../../drivers/__tests__/catalog-fixtures.js';
import { call, gate, update } from '../../drivers/__tests__/fake-governed-driver.js';
import type { DiffBlock, ToolCallReport } from '../../drivers/governed-driver.js';
import { createKiroAcpDriver } from '../../drivers/kiro-driver-acp.js';
import type { Lstat } from '../agent/ask-title.js';
import {
   allow, approvalLinesIn, approvalText, askedAbout, begin, cardIds, createCx, createDriverSpy,
   createLogger, createScriptedDriver, deferred, detailsOf, editReport, editWith, eventsOf, fsError,
   isApprovalLine, isAskDetail, lastTitled, lstatHeld, lstatOf, makeAgent, newSessionArgs, playScript,
   reject, requestsOf, runTurn, textParam, updatesOf, type Cx, type LogEntry,
} from './agent.helpers.js';

const BLOCK: DiffBlock = { path: '/repo/new.ts', oldText: 'one', newText: 'two' };

/** What an ask's content holds for `BLOCK` and for the agent title "Edit a.ts". */
const DIFF        = { type: 'diff', path: '/repo/new.ts', oldText: 'one', newText: 'two' };
const TITLE_BLOCK = { type: 'content', content: { type: 'text', text: 'Agent\'s description: Edit a.ts' } };

const OLD_CANARY    = 'CANARY-OLD-3c4d';
const NEW_CANARY    = 'CANARY-NEW-5e6f';
const LOOKUP_CANARY = 'CANARY-LOOKUP-1a2b';

/** The diff items of an ask's content. */
const diffsOf = (content: any[]) => content.filter(item => 'diff' === item.type);

/** A lookup that finds `path`. */
const found = (path = '/repo/new.ts') => lstatOf({ [path]: 'found' }).lstat;

/** A lookup that fails with the error code `code` (no code when absent); its message is a canary. */
const failsWith = (code?: string) => (): Lstat => () =>
   Promise.reject(Object.assign(new Error(LOOKUP_CANARY), undefined === code ? {} : { code }));

/** What Kiro's V3 server reports at initialize, and the options it offers with a permission request. */
const V3 = {
   protocolVersion: 1, authMethods: [],
   agentCapabilities: {
      sessionCapabilities: { list: {} }, _meta: { kiro: { extensionMethods: ['_kiro/example'] } },
   },
};
const KIRO_OPTIONS = [
   { optionId: 'accept',        name: 'Allow',        kind: 'allow_once' },
   { optionId: 'always-accept', name: 'Always allow', kind: 'allow_always' },
   { optionId: 'reject',        name: 'Deny',         kind: 'reject_once' },
   { optionId: 'always-reject', name: 'Always deny',  kind: 'reject_always' },
];

/** The empty block Kiro v3 sends on the update just before its request. */
const EMPTY = { type: 'diff', path: '', oldText: '', newText: '' };

/** What a source of blocks gives back for one ask. */
interface Asked {
   request:  any;
   detail:   any;
   cx:       Cx;
   logger:   { entries: LogEntry[] };
   records?: unknown[];
}
type Source = (block: DiffBlock, lstat: Lstat) => Promise<Asked>;

/**
 * One edit as the recorded Kiro v3 flow sends it (a stream card, the empty block, then the request
 * with the tool id in its `_meta`), through the real Kiro driver, asked about by the service.
 */
async function kiroEdit(block: DiffBlock, lstat: Lstat): Promise<Asked> {
   const { agents, connect } = fakeAgents(1);
   const agent = agents[0];
   agent.respond('initialize', () => V3);
   const logger      = createLogger();
   const diagnostics = createDiagnostics();
   const driver      = createKiroAcpDriver({ connect, logger, diagnostics });
   const creates     = null === block.oldText;
   const rawInput    = creates
      ? { path: block.path, text: block.newText }
      : { path: block.path, oldStr: block.oldText, newStr: block.newText };
   const script = scriptFor(agent, []);
   const id     = 'edit_toolu_01';
   agent.respond('session/prompt', async () => {
      await script.call({
         toolCallId: id, title: 'Edit', kind: 'edit', status: 'pending', locations: [{ path: block.path }],
         rawInput, _meta: { kiro: { toolOrigin: 'default' } },
      });
      await script.update({ toolCallId: id, status: 'pending', content: [EMPTY] });
      await script.ask(
         { toolCallId: id, status: 'pending', title: 'Replace in File' }, KIRO_OPTIONS,
         { kiro: { toolId: creates ? 'fs_write' : 'str_replace' } },
      );
      return { stopReason: 'end_turn' };
   });
   const cx   = createCx({ permission: reject });
   const made = makeAgent({ driver, logger, lstat });
   const { sessionId } = await made.agent.newSession(newSessionArgs());
   await made.agent.prompt({ sessionId, ...textParam('go') }, cx);
   const closing = driver.close();
   agent.exit(0);
   await closing;
   return {
      cx, logger, records: diagnostics.records,
      request: requestsOf(cx)[0].params.toolCall, detail: detailsOf(cx)[0].params.update,
   };
}

/** The two ways a block reaches the service: the agent's own block, and Kiro's mapped block. */
const SOURCES: Array<[string, Source]> = [
   ['an agent block', (block, lstat) => askedAbout(
      editWith([block], { paths: [block.path], rawInput: { path: block.path, text: block.newText } }),
      { lstat },
   )],
   ['a Kiro edit', kiroEdit],
];

/** Every path or lookup on which a create claim is sent, with the title the ask shows. */
const CASES: Array<[string, string, (path: string) => Lstat, string]> = [
   ['a missing path', '/repo/a.ts', () => lstatOf().lstat, 'Create /repo/a.ts'],
   ['a relative path', 'src/a.ts', () => lstatOf().lstat, 'Edit or create src/a.ts'],
   ['a file URL', 'file:///repo/a.ts', () => lstatOf().lstat, 'Edit or create file:///repo/a.ts'],
   ['a lookup that fails with EACCES', '/repo/a.ts', failsWith('EACCES'), 'Edit or create /repo/a.ts'],
   ['a lookup that fails with ELOOP', '/repo/a.ts', failsWith('ELOOP'), 'Edit or create /repo/a.ts'],
   ['a lookup that fails with ENOTDIR', '/repo/a.ts', failsWith('ENOTDIR'), 'Edit or create /repo/a.ts'],
   ['a lookup that fails with no code', '/repo/a.ts', failsWith(), 'Edit or create /repo/a.ts'],
   ['a lookup that rejects with a string', '/repo/a.ts', () => () => Promise.reject(LOOKUP_CANARY),
      'Edit or create /repo/a.ts'],
   ['a lookup that throws a string', '/repo/a.ts', () => () => { throw LOOKUP_CANARY; },
      'Edit or create /repo/a.ts'],
];

describe('an ask for an edit carries its diff', () => {
   it('[H] one block is in the detail and in the request, with the agent title once', async () => {
      const { request, detail } = await askedAbout(editWith([BLOCK]), { lstat: found() });
      expect(request.title).toBe('Edit /repo/new.ts');
      expect(request.content).toStrictEqual([TITLE_BLOCK, DIFF]);
      expect(detail.content).toStrictEqual(request.content);
      expect(JSON.stringify(request.content).split('Edit a.ts')).toHaveLength(2);
   });

   it.each([
      ['a plain title', 'Edit a.ts'],
      ['a title with spaces around it', '  Edit a.ts  '],
      ['a title with a backtick and a line break', 'Edit `a`\nnow'],
   ])('the agent title is sent as given, and the request title stays the service\'s: %s',
      async (_name, title) => {
         const { request } = await askedAbout(editWith([BLOCK], { title }));
         expect(request.content).toStrictEqual([
            { type: 'content', content: { type: 'text', text: `Agent's description: ${title}` } }, DIFF,
         ]);
         expect(request.title).toBe('Create /repo/new.ts');
         expect(request.rawInput.agentTitle).toBe(title);
      },
   );

   it.each([
      ['an empty title', ''],
      ['a title of spaces', '   '],
      ['a title of white space characters', '\n\t \r'],
   ])('a blank agent title gives no title block, and the diff stays: %s', async (_name, title) => {
      const { request } = await askedAbout(editWith([BLOCK], { title }));
      expect(request.content).toStrictEqual([DIFF]);
   });

   it('several blocks keep their order, and the same path twice is sent twice', async () => {
      const blocks: DiffBlock[] = [
         { path: '/repo/b.ts', oldText: 'b1', newText: 'b2' },
         { path: '/repo/a.ts', oldText: 'a1', newText: 'a2' },
         { path: '/repo/b.ts', oldText: 'b3', newText: 'b4' },
      ];
      const { request } = await askedAbout(editWith(blocks));
      expect(diffsOf(request.content)).toStrictEqual(blocks.map(block => ({ type: 'diff', ...block })));
   });

   it.each([
      ['a report with no blocks', editReport],
      ['a report with an empty list of blocks', { ...editReport, diffBlocks: [] }],
   ] as Array<[string, ToolCallReport]>)('[H] nothing to send, no content: %s', async (_name, report) => {
      const { request, detail } = await askedAbout(report);
      expect(request).not.toHaveProperty('content');
      expect(detail).not.toHaveProperty('content');
      expect(Object.keys(request).sort()).toEqual(['kind', 'locations', 'rawInput', 'title', 'toolCallId']);
      expect(Object.keys(detail).sort())
         .toEqual(['kind', 'locations', 'rawInput', 'sessionUpdate', 'title', 'toolCallId']);
   });

   it('[H] no card, stream update or outcome update holds the content or the diff text', async () => {
      const marked = editWith([{ path: '/repo/new.ts', oldText: 'one', newText: NEW_CANARY }]);
      const { cx } = await playScript([
         call({ id: 'c1', kind: 'edit', title: 'Edit a.ts' }),
         update({ id: 'c1', status: 'running' }),
         gate({ ...marked, id: 'c1' }),
         update({ id: 'c1', status: 'completed' }),
      ]);
      const others = updatesOf(cx, cardIds(cx)[0]).filter(each => !isAskDetail(each));
      expect(others.length).toBeGreaterThan(2);
      for (const each of others) {
         expect(each).not.toHaveProperty('content');
         expect(JSON.stringify(each)).not.toContain(NEW_CANARY);
      }
      expect(JSON.stringify(detailsOf(cx))).toContain(NEW_CANARY);
   });

   it('a call with no id: its card of its own and the request carry the same content', async () => {
      const { cx } = await runTurn([editWith([BLOCK])]);
      const detail = detailsOf(cx)[0].params.update;
      const { toolCall } = requestsOf(cx)[0].params;
      expect(toolCall.content).toStrictEqual([TITLE_BLOCK, DIFF]);
      const { sessionUpdate, status, ...fields } = detail;
      expect(fields).toStrictEqual(toolCall);
   });

   it.each([
      ['an execute', { kind: 'execute', title: 'Run', command: 'git status -s' }],
      ['a fetch', { kind: 'fetch', title: 'Get docs' }],
      ['an other', { kind: 'other', title: 'Switch mode' }],
      ['a delete', { kind: 'delete', title: 'Remove', paths: ['/repo/new.ts'] }],
      ['a move', { kind: 'move', title: 'Move', paths: ['/repo/new.ts', '/repo/b.ts'] }],
   ] as Array<[string, ToolCallReport]>)(
      '%s that carries blocks asks with no diff',
      async (_name, report) => {
         const { request, detail, cx } = await askedAbout({ ...report, diffBlocks: [BLOCK] });
         expect(request).not.toHaveProperty('content');
         expect(detail).not.toHaveProperty('content');
         expect(approvalLinesIn(cx)).toEqual([approvalText(request.title)]);
      },
   );

   it(
      '[H] a diff of 1 MB each way is sent whole, in the request, the detail and the chat line',
      async () => {
         const oldText = 'o'.repeat(1024 * 1024);
         const newText = 'n'.repeat(1024 * 1024);
         const { request, detail, cx } = await askedAbout(
            editWith([{ path: '/repo/new.ts', oldText, newText }]),
         );
         for (const content of [request.content, detail.content]) {
            const [sent] = diffsOf(content);
            expect(sent.oldText === oldText && sent.newText === newText).toBe(true);
         }
         const line = approvalLinesIn(cx)[0];
         expect(line.includes(oldText) && line.includes(newText)).toBe(true);
      },
   );

   it.each([
      ['a relative path', { path: 'src/a.ts', oldText: 'one', newText: 'two' }],
      ['a file URL', { path: 'file:///repo/a.ts', oldText: 'one', newText: 'two' }],
      ['a path with a double slash', { path: '/repo//a.ts', oldText: 'one', newText: 'two' }],
      ['CRLF line breaks', { path: '/repo/a.ts', oldText: 'a\r\nb', newText: 'c\r\nd' }],
      ['tabs and trailing spaces', { path: '/repo/a.ts', oldText: '\ta  ', newText: '\tb  \n' }],
      ['a create claim', { path: '/repo/new.ts', oldText: null, newText: 'x' }],
   ] as Array<[string, DiffBlock]>)(
      '[H] the block is sent as the report holds it: %s',
      async (_name, block) => {
         const { request } = await askedAbout(editWith([block]));
         expect(diffsOf(request.content)).toStrictEqual([{ type: 'diff', ...block }]);
      },
   );

   it('two asks open at once keep their own content', async () => {
      const answers = [deferred<unknown>(), deferred<unknown>()];
      const cx      = createCx({ respond: (_params, index) => answers[index].promise });
      const other   = editWith(
         [{ path: '/repo/b.ts', oldText: 'x', newText: 'y' }], { paths: ['/repo/b.ts'] },
      );
      const driver  = createDriverSpy(async (_command: string, options: any) => {
         await Promise.all([
            options.onToolCall({ ...editWith([BLOCK]), id: 'c1' }),
            options.onToolCall({ ...other, id: 'c2' }),
         ]);
         return { text: '', sessionId: 'drv', toolCalls: [] };
      });
      const { turn } = await begin(driver, { cx });
      await vi.waitFor(() => expect(requestsOf(cx)).toHaveLength(2));
      const [first, second] = requestsOf(cx).map(request => request.params.toolCall);
      expect(diffsOf(first.content)).toStrictEqual([DIFF]);
      expect(diffsOf(second.content))
         .toStrictEqual([{ type: 'diff', path: '/repo/b.ts', oldText: 'x', newText: 'y' }]);
      const details = detailsOf(cx).map(each => each.params.update);
      expect(details.map(each => diffsOf(each.content).map(item => item.path))).toEqual([
         ['/repo/new.ts'], ['/repo/b.ts'],
      ]);
      answers[0].resolve({ outcome: allow });
      answers[1].resolve({ outcome: allow });
      await turn;
   });

   describe('with no ask', () => {
      const marked = editWith([{ path: '/repo/new.ts', oldText: 'one', newText: NEW_CANARY }]);

      it.each([
         ['a rule approves the call', async () => (await runTurn(
            [{ ...marked, id: 'c1' }], { rules: [{ kind: 'edit', action: 'approve' }] })).cx],
         ['a rule denies the call', async () => (await runTurn(
            [{ ...marked, id: 'c1' }], { rules: [{ kind: 'edit', action: 'deny' }] })).cx],
         ['the call is reported after its turn ended', async () => {
            let seen: any;
            const driver = createDriverSpy(async (_command: string, options: any) => {
               seen = options;
               return { text: 'ok', sessionId: 'drv', toolCalls: [] };
            });
            const { cx, turn } = await begin(driver);
            await turn;
            await seen.onToolCall(marked);
            return cx;
         }],
         ['the call is reported after the cancel', async () => {
            const started = deferred();
            const proceed = deferred();
            const driver  = createDriverSpy(async (_command: string, options: any) => {
               started.resolve();
               await proceed.promise;
               await options.onToolCall(marked);
               return { text: 'ok', sessionId: 'drv', toolCalls: [] };
            });
            const { agent, sessionId, cx, turn } = await begin(driver);
            await started.promise;
            await agent.cancel({ sessionId });
            proceed.resolve();
            await turn;
            return cx;
         }],
      ] as Array<[string, () => Promise<Cx>]>)('[H] %s: no diff and no chat line', async (_name, run) => {
         const cx = await run();
         expect(JSON.stringify(cx.calls)).not.toContain(NEW_CANARY);
         expect(approvalLinesIn(cx)).toEqual([]);
         expect(requestsOf(cx)).toHaveLength(0);
      });
   });

   it('after a governance failure the ask still shows the blocks, and the note', async () => {
      const failing = { evaluateToolCall: () => { throw new Error('evaluation blew up'); } };
      const { request } = await askedAbout(editWith([BLOCK]), { governance: failing });
      expect(request.content).toStrictEqual([TITLE_BLOCK, DIFF]);
      expect(request.rawInput.note).toBe('governance could not evaluate this action');
   });

   it('the other fields are as they are with no blocks', async () => {
      const block: DiffBlock = { path: '/repo/a.ts', oldText: 'a', newText: 'b' };
      const withBlocks = await askedAbout({ ...editReport, diffBlocks: [block] });
      const without    = await askedAbout(editReport);
      const { content, ...request } = withBlocks.request;
      const { content: detailContent, ...detail } = withBlocks.detail;
      expect(content).toStrictEqual([TITLE_BLOCK, { type: 'diff', ...block }]);
      expect(detailContent).toStrictEqual(content);
      expect(request).toStrictEqual(without.request);
      expect(detail).toStrictEqual(without.detail);
      expect(request.rawInput).toMatchObject({
         agentTitle: 'Edit a.ts', diff: '- a\n+ b', rawInput: { path: '/repo/a.ts' },
      });
      expect(lastTitled(withBlocks.cx, cardIds(withBlocks.cx)[0]).title)
         .toBe(lastTitled(without.cx, cardIds(without.cx)[0]).title);
   });
});

describe.each(SOURCES)('a create claim from %s', (_source, run) => {
   it('[H] is not sent when the path is found, and the raw input stays', async () => {
      const path = '/repo/a.ts';
      const { request, detail, cx } = await run(
         { path, oldText: null, newText: 'x' }, lstatOf({ [path]: 'found' }).lstat,
      );
      expect(request.title).toBe('Edit /repo/a.ts');
      expect(request).not.toHaveProperty('content');
      expect(detail).not.toHaveProperty('content');
      expect(approvalLinesIn(cx)).toEqual([approvalText('Edit /repo/a.ts')]);
      expect(request.rawInput.rawInput).toStrictEqual({ path, text: 'x' });
   });

   it.each(CASES)(
      '[H] is sent, and the lookup\'s error text stays out: %s',
      async (_name, path, lookup, title) => {
         const block = { path, oldText: null, newText: 'NEW-TEXT' };
         const { request, detail, cx, logger } = await run(block, lookup(path));
         expect(request.title).toBe(title);
         expect(diffsOf(request.content)).toStrictEqual([{ type: 'diff', ...block }]);
         expect(detail.content).toStrictEqual(request.content);
         expect(approvalLinesIn(cx)[0]).toContain('NEW-TEXT');
         expect(JSON.stringify([cx.calls, logger.entries])).not.toContain(LOOKUP_CANARY);
      },
   );
});

describe('which blocks are sent', () => {
   it.each([
      ['found: not sent', { '/repo/a.ts': 'found' }, false],
      ['missing: sent', {}, true],
   ])('an absent old text acts as null: %s', async (_name, answers, sent) => {
      const block = { path: '/repo/a.ts', newText: 'x' } as unknown as DiffBlock;
      const { request } = await askedAbout(
         editWith([block], { paths: ['/repo/a.ts'] }), { lstat: lstatOf(answers).lstat },
      );
      expect(diffsOf(request.content ?? [])).toStrictEqual(
         sent ? [{ type: 'diff', path: '/repo/a.ts', oldText: null, newText: 'x' }] : [],
      );
   });

   it('an empty old text is not a create claim: it is sent when the path is found', async () => {
      const block: DiffBlock = { path: '/repo/a.ts', oldText: '', newText: 'x' };
      const { request } = await askedAbout(
         editWith([block], { paths: ['/repo/a.ts'] }), { lstat: found('/repo/a.ts') },
      );
      expect(diffsOf(request.content)).toStrictEqual([{ type: 'diff', ...block }]);
   });

   it.each([
      ['found', { '/repo/a.ts': 'found' }],
      ['missing', {}],
      ['not judged', { '/repo/a.ts': 'EACCES' }],
   ] as Array<[string, Record<string, string>]>)(
      'a replace needs no judgement: sent when the path is %s',
      async (_name, answers) => {
         const block: DiffBlock = { path: '/repo/a.ts', oldText: 'one', newText: 'two' };
         const { request } = await askedAbout(
            editWith([block], { paths: ['/repo/a.ts'] }), { lstat: lstatOf(answers).lstat },
         );
         expect(diffsOf(request.content)).toStrictEqual([{ type: 'diff', ...block }]);
      },
   );

   it(
      '[H] each block is judged by its own path, and only the found create claim is left out',
      async () => {
         const blocks: DiffBlock[] = [
            { path: '/repo/found.ts',   oldText: null,  newText: 'f' },
            { path: '/repo/replace.ts', oldText: 'one', newText: 'two' },
            { path: '/repo/missing.ts', oldText: null,  newText: 'm' },
            { path: 'src/relative.ts',  oldText: null,  newText: 'r' },
            { path: '/repo/denied.ts',  oldText: null,  newText: 'd' },
         ];
         const { lstat } = lstatOf({ '/repo/found.ts': 'found', '/repo/denied.ts': 'EACCES' });
         const { request, cx } = await askedAbout(
            editWith(blocks, { paths: ['/repo/other.ts'] }), { lstat },
         );
         expect(diffsOf(request.content)).toStrictEqual(
            blocks.slice(1).map(block => ({ type: 'diff', ...block })),
         );
         expect(JSON.stringify(cx.calls)).not.toContain('/repo/found.ts');
      },
   );

   it('each path is looked up once for the whole ask: the title first, then the blocks', async () => {
      const fake = lstatOf();
      const blocks: DiffBlock[] = [
         { path: '/repo/new.ts',   oldText: null, newText: 'a' },
         { path: '/repo/extra.ts', oldText: null, newText: 'b' },
         { path: '/repo/extra.ts', oldText: null, newText: 'c' },
         { path: '/repo/over.ts',  oldText: 'x',  newText: 'y' },
      ];
      await askedAbout(
         editWith(blocks, { paths: ['/repo/new.ts', '/repo/other.ts'] }), { lstat: fake.lstat },
      );
      expect(fake.asked).toEqual(['/repo/new.ts', '/repo/other.ts', '/repo/extra.ts']);
   });

   it('the lookups of the blocks run together, not one after another', async () => {
      const held = lstatHeld();
      const blocks: DiffBlock[] = [
         { path: '/repo/a.ts', oldText: null, newText: 'a' },
         { path: '/repo/b.ts', oldText: null, newText: 'b' },
      ];
      const scripted = createScriptedDriver();
      scripted.script([gate({ ...editWith(blocks), id: 'c1' })]);
      const { turn, cx } = await begin(scripted.driver, { lstat: held.lstat });
      await vi.waitFor(() => expect(held.asked).toEqual(['/repo/new.ts', '/repo/a.ts', '/repo/b.ts']));
      held.release();
      await turn;
      expect(requestsOf(cx)).toHaveLength(1);
   });

   it('[H] a lookup for a block that never settles does not hold up the cancel', async () => {
      const asked: string[] = [];
      const lstat: Lstat = path => {
         asked.push(path);
         return '/repo/hang.ts' === path ? new Promise(() => undefined) : Promise.reject(fsError('ENOENT'));
      };
      const hanging: DiffBlock = { path: '/repo/hang.ts', oldText: null, newText: 'x' };
      const scripted = createScriptedDriver();
      scripted.script([
         call({ id: 'c1', kind: 'edit', title: 'Edit a.ts' }), gate({ ...editWith([hanging]), id: 'c1' }),
      ]);
      const { agent, sessionId, cx, turn, logger } = await begin(scripted.driver, { lstat });
      await vi.waitFor(() => expect(asked).toContain('/repo/hang.ts'));
      await agent.cancel({ sessionId });
      await expect(turn).resolves.toEqual({ stopReason: 'cancelled' });
      expect(detailsOf(cx)).toHaveLength(0);
      expect(requestsOf(cx)).toHaveLength(0);
      expect(scripted.decisions).toEqual(['deny']);
      expect(lastTitled(cx, cardIds(cx)[0]).title).toBe('Edit a.ts - cancelled');
      expect(eventsOf(logger, 'governance_outcome')[0].data)
         .toMatchObject({ action: 'deny', answeredBy: 'cancel', reason: 'cancelled' });
   });

   describe('with the real file system', () => {
      const dirOf       = useTempDir();
      const FILE_CANARY = 'CANARY-FILE-CONTENT-7a8b';

      it(
         '[H] a found file and a dangling link are not sent, a missing path is, and no file is read',
         async () => {
            const dir      = dirOf();
            const existing = writeFile(join(dir, 'exists.txt'), FILE_CANARY);
            const dangling = join(dir, 'dangling');
            symlinkSync(join(dir, 'nowhere'), dangling);
            const missing  = join(dir, 'missing.txt');
            const blocks: DiffBlock[] = [existing, dangling, missing]
               .map(path => ({ path, oldText: null, newText: 'new' }));
            const { request, cx, logger } = await askedAbout(
               editWith(blocks, { paths: [missing] }), { lstat: undefined },
            );
            expect(request.title).toBe(`Create ${missing}`);
            expect(diffsOf(request.content))
               .toStrictEqual([{ type: 'diff', path: missing, oldText: null, newText: 'new' }]);
            expect(JSON.stringify([cx.calls, logger.entries])).not.toContain(FILE_CANARY);
         },
      );
   });
});

describe.each(SOURCES)('the diff of %s', (_source, run) => {
   const block: DiffBlock = { path: '/repo/new.ts', oldText: OLD_CANARY, newText: NEW_CANARY };

   it(
      '[H] reaches only the ask: detail, request and chat line; no log, record or other update',
      async () => {
         const { cx, logger, records } = await run(block, lstatOf().lstat);
         const elsewhere = JSON.stringify(cx.calls.filter(each =>
            !isAskDetail(each.params.update) && 'session/request_permission' !== each.method
            && !isApprovalLine(each.params.update)));
         for (const canary of [OLD_CANARY, NEW_CANARY]) {
            expect(JSON.stringify(cx.calls), canary).toContain(canary);
            expect(elsewhere, canary).not.toContain(canary);
            expect(JSON.stringify(logger.entries), canary).not.toContain(canary);
            expect(JSON.stringify(records ?? []), canary).not.toContain(canary);
         }
      },
   );
});

describe('what a diff and the agent title leave in logs and errors', () => {
   it('[H] a line that cannot be delivered logs nothing of the diff, and no error text', async () => {
      const cx = createCx();
      cx.failNotify(2);
      const block: DiffBlock = { path: '/repo/new.ts', oldText: OLD_CANARY, newText: NEW_CANARY };
      const { logger } = await runTurn([{ ...editWith([block]), id: 'c1' }], { cx });
      expect(requestsOf(cx)).toHaveLength(0);
      const logs = JSON.stringify(logger.entries);
      for (const text of [OLD_CANARY, NEW_CANARY, 'SECRET-ERR']) { expect(logs, text).not.toContain(text); }
   });

   it(
      '[H] the agent title is in the raw input, the title block and the cards, and in no log or line',
      async () => {
         const title = 'CANARY-TITLE-9c0d';
         const { request, cx, logger } = await askedAbout(editWith([BLOCK], { title }));
         expect(request.rawInput.agentTitle).toBe(title);
         expect(request.content[0].content.text).toContain(title);
         expect(updatesOf(cx, cardIds(cx)[0])[0].title).toBe(title);
         expect(request.title).not.toContain(title);
         expect(approvalLinesIn(cx)[0]).not.toContain(title);
         expect(JSON.stringify(logger.entries)).not.toContain(title);
      },
   );

   it('the governance log entries of an edit with blocks have the fields they have without', async () => {
      const keysOf = (logger: { entries: LogEntry[] }) =>
         logger.entries.map(entry => [entry.event, Object.keys(entry.data).sort()]);
      const block: DiffBlock = { path: '/repo/block-only.ts', oldText: OLD_CANARY, newText: NEW_CANARY };
      const withBlocks = await askedAbout(editWith([block]));
      const without    = await askedAbout(editWith([]));
      expect(keysOf(withBlocks.logger)).toStrictEqual(keysOf(without.logger));
      const logs = JSON.stringify(withBlocks.logger.entries);
      for (const text of ['/repo/block-only.ts', OLD_CANARY, NEW_CANARY]) {
         expect(logs, text).not.toContain(text);
      }
   });
});
