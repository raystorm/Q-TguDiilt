import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { call, gate } from '../../drivers/__tests__/fake-governed-driver.js';
import { useTempDir, writeFile } from '../../drivers/__tests__/catalog-fixtures.js';
import type { ToolCallReport } from '../../drivers/governed-driver.js';
import {
   allow, begin, cardIds, createCx, createDriverSpy, createScriptedDriver, deferred, detailsOf,
   approvalText, eventsOf, flush, fsError, lastTitled, lstatHeld, lstatOf, namedTrace, readReport,
   reasonBlock, reject, requestsOf, runTurn, textParam, updatesOf, type Cx,
} from './agent.helpers.js';

/** Runs a turn that asks about `report` as the call `c1`; returns what the client was sent. */
async function asked(report: ToolCallReport, options: Record<string, unknown> = {}) {
   const made = await runTurn([{ id: 'c1', ...report }], options);
   return {
      ...made,
      request: requestsOf(made.cx)[0].params.toolCall,
      detail:  detailsOf(made.cx)[0].params.update,
   };
}

const EDIT: ToolCallReport = { kind: 'edit', title: 'Edit a.ts', paths: ['/repo/a.ts'] };

type Row = [string, ToolCallReport, string, string[] | undefined, Record<string, unknown>];
const ROWS: Row[] = [
   ['an execute', { kind: 'execute', title: 'Run', command: 'git status -s' },
      'Run: git status -s', undefined, { command: 'git status -s' }],
   ['an edit', EDIT, 'Create /repo/a.ts', ['/repo/a.ts'], { paths: ['/repo/a.ts'] }],
   ['a delete', { kind: 'delete', title: 'Remove', paths: ['/repo/a.ts'] },
      'Delete /repo/a.ts', ['/repo/a.ts'], { paths: ['/repo/a.ts'] }],
   ['a move', { kind: 'move', title: 'Move', paths: ['/repo/a.ts', '/repo/b.ts'] },
      'Move: /repo/a.ts, /repo/b.ts', ['/repo/a.ts', '/repo/b.ts'],
      { paths: ['/repo/a.ts', '/repo/b.ts'] }],
   ['a fetch', { kind: 'fetch', title: 'Get docs' },
      'Fetch (agent\'s description: "Get docs")', undefined, {}],
   ['an other', { kind: 'other', title: 'Switch mode' },
      'Other tool (agent\'s description: "Switch mode")', undefined, {}],
   ['a read', { kind: 'read', title: 'Read a.ts', paths: ['/repo/a.ts'] },
      'Read (agent\'s description: "Read a.ts")', ['/repo/a.ts'], { paths: ['/repo/a.ts'] }],
   ['a search', { kind: 'search', title: 'Find x' },
      'Search (agent\'s description: "Find x")', undefined, {}],
   ['a think', { kind: 'think', title: 'Plan' },
      'Think (agent\'s description: "Plan")', undefined, {}],
];

describe('the request: kind, title, paths and raw input', () => {
   it.each(ROWS)('[H] %s: the request names the call', async (_name, report, title, paths, raw) => {
      const { request, cx } = await asked(report);
      expect(request).toStrictEqual({
         toolCallId: cardIds(cx)[0],
         kind:       report.kind,
         title,
         ...(undefined !== paths ? { locations: paths.map(path => ({ path })) } : {}),
         rawInput:   { ...raw, kind: report.kind, agentTitle: report.title },
         content:    [reasonBlock()],
      });
   });

   it('[H] the agent title never becomes the request title', async () => {
      const run = await asked({ kind: 'execute', title: 'Edit /etc/passwd', command: 'ls' });
      expect(run.request.title).toBe('Run: ls');
      expect(run.request.rawInput.agentTitle).toBe('Edit /etc/passwd');
      const edit = await asked({ ...EDIT, title: 'Run: rm -rf /' });
      expect(edit.request.title).toBe('Create /repo/a.ts');
      expect(edit.request.rawInput.agentTitle).toBe('Run: rm -rf /');
   });

   it.each([
      ['5000 characters', `echo ${'x'.repeat(4995)}`],
      ['a secret', 'echo token=abc123def456'],
      ['quotes, a variable, a pipe, a redirect and a chain',
         'grep "a b" "$HOME/x" | sort > out.txt && echo \'done\''],
   ])('[H] the title of an execute holds the whole command, uncut: %s', async (_name, command) => {
      const { request, detail } = await asked({ kind: 'execute', title: 'Run', command });
      expect(request.title).toBe(`Run: ${command}`);
      expect(detail.title).toBe(`Run: ${command}`);
      expect(detail.rawInput.command).toBe(command);
   });

   it('every path appears in full, in the order the agent gave them', async () => {
      const paths = ['/repo/z.ts', '/repo/a.ts', '/repo/m.ts'];
      const { request } = await asked({ ...EDIT, paths });
      expect(request.locations).toEqual(paths.map(path => ({ path })));
      expect(request.title).toBe('Create 3 paths: /repo/z.ts; /repo/a.ts; /repo/m.ts');
   });

   it.each(['/repo/src/../a.ts', '/repo//a.ts'])('a path is shown as given: %s', async path => {
      const { request, cx } = await asked({ ...EDIT, paths: [path] });
      expect(requestsOf(cx)).toHaveLength(1);
      expect(request.title).toBe(`Create ${path}`);
      expect(request.locations).toEqual([{ path }]);
   });

   it.each([
      ['an edit of new and existing files', { ...EDIT, paths: ['/new.ts', '/old.ts'] },
         { '/old.ts': 'found' }, 'Edit or create 2 paths: /new.ts; /old.ts'],
      ['an edit of two new files', { ...EDIT, paths: ['/a', '/b'] }, {}, 'Create 2 paths: /a; /b'],
      ['an edit of three existing files', { ...EDIT, paths: ['/a', '/b', '/c'] },
         { '/a': 'found', '/b': 'found', '/c': 'found' }, 'Edit 3 paths: /a; /b; /c'],
      ['an edit where one lookup is refused', { ...EDIT, paths: ['/a', '/b'] }, { '/b': 'EACCES' },
         'Edit or create 2 paths: /a; /b'],
      ['a delete of two files', { kind: 'delete', title: 'Remove', paths: ['/a', '/b'] }, {},
         'Delete 2 paths: /a; /b'],
      ['a delete of one file', { kind: 'delete', title: 'Remove', paths: ['/a'] }, {}, 'Delete /a'],
      ['a move of one path', { kind: 'move', title: 'Move', paths: ['/a'] }, {}, 'Move: /a'],
      ['a move of three paths', { kind: 'move', title: 'Move', paths: ['/a', '/b', '/c'] }, {},
         'Move: /a, /b, /c'],
   ] as Array<[string, ToolCallReport, Record<string, string>, string]>)(
      'several paths say the verb once, with a count: %s',
      async (_name, report, answers, title) => {
         const { request } = await asked(report, { lstat: lstatOf(answers).lstat });
         expect(request.title).toBe(title);
      },
   );

   it.each([
      ['an empty entry', ['', '/repo/a.ts'], 'Create /repo/a.ts', ['/repo/a.ts']],
      ['an entry of spaces', ['  ', '/repo/c.ts', '/repo/d.ts'],
         'Create 2 paths: /repo/c.ts; /repo/d.ts', ['/repo/c.ts', '/repo/d.ts']],
   ])('a blank path is left out of title and locations: %s',
      async (_name, paths, title, shown) => {
         const { request } = await asked({ ...EDIT, paths });
         expect(request.title).toBe(title);
         expect(request.locations).toEqual(shown.map(path => ({ path })));
      },
   );

   it('an entry that is not text is left out, and the call is asked anyway', async () => {
      const paths = [42, '/repo/b.ts'] as unknown as ToolCallReport['paths'];
      const { request } = await asked({ ...EDIT, paths });
      expect(request.title).toBe('Create /repo/b.ts');
      expect(request.locations).toEqual([{ path: '/repo/b.ts' }]);
      expect(request.rawInput.note).toBe('governance could not evaluate this action');
   });

   it('an edit with no usable path is denied by governance and never asked', async () => {
      const { cx, logger } = await runTurn([{ ...EDIT, id: 'c1', paths: ['', '  '] }]);
      expect(detailsOf(cx)).toHaveLength(0);
      expect(requestsOf(cx)).toHaveLength(0);
      expect(eventsOf(logger, 'governance_decision')[0].data).toMatchObject({ action: 'deny' });
   });

   it('[H] a call with no id gets its own card; the request names it the same way', async () => {
      const { cx } = await runTurn([EDIT]);
      const detail = detailsOf(cx)[0].params.update;
      const { toolCall } = requestsOf(cx)[0].params;
      expect(detail.sessionUpdate).toBe('tool_call');
      expect(detail.status).toBe('pending');
      expect(detail.toolCallId).toMatch(/^t\d+\.ask1$/);
      expect(toolCall.toolCallId).toBe(detail.toolCallId);
      const { sessionUpdate, status, ...fields } = detail;
      expect(fields).toEqual(toolCall);
      expect(toolCall.title).toBe('Create /repo/a.ts');
   });

   it('two calls open at once keep their own fields and their own answers', async () => {
      const answers = [deferred<unknown>(), deferred<unknown>()];
      const cx      = createCx({ respond: (_params, index) => answers[index].promise });
      const decided: string[] = [];
      const driver = createDriverSpy(async (_command: string, options: any) => {
         decided.push(...await Promise.all([
            options.onToolCall({ ...EDIT, id: 'c1' }),
            options.onToolCall({ id: 'c2', kind: 'execute', title: 'Run', command: 'ls' }),
         ]));
         return { text: '', sessionId: 'drv', toolCalls: [] };
      });
      const { turn } = await begin(driver, { cx });
      await vi.waitFor(() => expect(requestsOf(cx)).toHaveLength(2));
      const [first, second] = requestsOf(cx).map(request => request.params.toolCall);
      expect([first.kind, first.title]).toEqual(['edit', 'Create /repo/a.ts']);
      expect([second.kind, second.title]).toEqual(['execute', 'Run: ls']);
      expect(first.toolCallId).not.toBe(second.toolCallId);
      answers[1].resolve({ outcome: allow });
      answers[0].resolve({ outcome: reject });
      await turn;
      expect(decided).toEqual(['deny', 'approve']);
   });

   it('an ask after a governance failure still has the title and the paths', async () => {
      const failing = { evaluateToolCall: () => { throw new Error('evaluation blew up'); } };
      const { request } = await asked(EDIT, { governance: failing });
      expect(request.title).toBe('Create /repo/a.ts');
      expect(request.locations).toEqual([{ path: '/repo/a.ts' }]);
      expect(request.rawInput.note).toBe('governance could not evaluate this action');
   });
});

describe('create or edit', () => {
   const titleWith = async (lstat: unknown, paths = ['/repo/a.ts']) =>
      (await asked({ ...EDIT, paths }, { lstat })).request.title;

   it('[H] a path that is not found is a create', async () => {
      expect(await titleWith(lstatOf({ '/repo/a.ts': 'ENOENT' }).lstat)).toBe('Create /repo/a.ts');
   });

   it.each([
      ['a file', {}],
      ['a directory', { isDirectory: () => true }],
      ['a symbolic link', { isSymbolicLink: () => true }],
   ])('[H] a path that exists is an edit: %s', async (_name, stat) => {
      expect(await titleWith(() => Promise.resolve(stat))).toBe('Edit /repo/a.ts');
   });

   it.each(['ENOTDIR', 'EACCES', 'ELOOP', 'ENAMETOOLONG', 'EIO'])(
      '[H] the error %s is an edit or create, and the call is still asked', async code => {
         const { lstat } = lstatOf({ '/repo/a.ts': code });
         const { request, cx } = await asked(EDIT, { lstat });
         expect(request.title).toBe('Edit or create /repo/a.ts');
         expect(requestsOf(cx)).toHaveLength(1);
      },
   );

   it('[H] an error with no code is an edit or create', async () => {
      const title = await titleWith(() => Promise.reject(new Error('odd')));
      expect(title).toBe('Edit or create /repo/a.ts');
   });

   it.each([
      ['src/a.ts', '/work/src/a.ts'],
      ['./a.ts', '/work/a.ts'],
      ['../a.ts', '/a.ts'],
   ])(
      '[H] a relative path is looked up in the working folder, and shown as given: %s', async (path, looked) => {
         const fake = lstatOf({ [looked]: 'found' });
         expect(await titleWith(fake.lstat, [path])).toBe(`Edit ${path}`);
         expect(fake.asked).toEqual([looked]);
      },
   );

   it('the path is looked up once, as the agent gave it, and every path in order', async () => {
      const one = lstatOf();
      await titleWith(one.lstat, ['/repo/src/../a.ts']);
      expect(one.asked).toEqual(['/repo/src/../a.ts']);
      const three = lstatOf();
      await titleWith(three.lstat, ['/c', '/a', '/b']);
      expect(three.asked).toEqual(['/c', '/a', '/b']);
   });

   it.each([
      ['an execute', { kind: 'execute', title: 'Run', command: 'ls' }],
      ['a delete', { kind: 'delete', title: 'Remove', paths: ['/a'] }],
      ['a move', { kind: 'move', title: 'Move', paths: ['/a', '/b'] }],
      ['a fetch', { kind: 'fetch', title: 'Get' }],
      ['an other', { kind: 'other', title: 'Switch' }],
      ['a read', readReport],
      ['a search', { kind: 'search', title: 'Find' }],
      ['a think', { kind: 'think', title: 'Plan' }],
   ] as Array<[string, ToolCallReport]>)(
      '[H] the file system is not looked up for %s', async (_name, report) => {
         const fake = lstatOf({ '/a': 'found' });
         const { cx } = await asked(report, { lstat: fake.lstat });
         expect(requestsOf(cx)).toHaveLength(1);
         expect(fake.asked).toEqual([]);
      },
   );

   it.each([['approves', 'approve'], ['denies', 'deny']])(
      'the file system is not looked up for an edit that a rule %s', async (_name, action) => {
         const fake = lstatOf();
         const rules  = [{ kind: 'edit', action }];
         const { cx } = await runTurn([{ ...EDIT, id: 'c1' }], { lstat: fake.lstat, rules });
         expect(requestsOf(cx)).toHaveLength(0);
         expect(fake.asked).toEqual([]);
      },
   );

   it('[H] the agent\'s diff does not decide between create and edit', async () => {
      const { lstat } = lstatOf({ '/repo/a.ts': 'found' });
      const found = await asked({ ...EDIT, diff: '--- /dev/null\n+++ /repo/a.ts' }, { lstat });
      expect(found.request.title).toBe('Edit /repo/a.ts');
      const missing = await asked({ ...EDIT, diff: '- old\n+ new' });
      expect(missing.request.title).toBe('Create /repo/a.ts');
   });

   it('[H] the title is made once, before the detail; the request says the same', async () => {
      let lookups = 0;
      const lstat = () => 0 === lookups++ ? Promise.reject(fsError('ENOENT')) : Promise.resolve({});
      const cx      = createCx();
      const release = cx.holdNotify(1);
      const scripted = createScriptedDriver();
      scripted.script([
         call({ id: 'c1', kind: 'edit', title: 'Edit a.ts' }), gate({ ...EDIT, id: 'c1' }),
      ]);
      const { turn } = await begin(scripted.driver, { cx, lstat });
      await vi.waitFor(() => expect(detailsOf(cx)).toHaveLength(1));
      release();
      await turn;
      expect(lookups).toBe(1);
      expect(detailsOf(cx)[0].params.update.title).toBe('Create /repo/a.ts');
      expect(requestsOf(cx)[0].params.toolCall.title).toBe('Create /repo/a.ts');
   });

   it('paths that answer differently give the mixed verb, and are looked up in order', async () => {
      const fake = lstatOf({ '/repo/old.ts': 'found' });
      const paths = ['/repo/new.ts', '/repo/old.ts'];
      const { request } = await asked({ ...EDIT, paths }, { lstat: fake.lstat });
      expect(request.title).toBe('Edit or create 2 paths: /repo/new.ts; /repo/old.ts');
      expect(fake.asked).toEqual(['/repo/new.ts', '/repo/old.ts']);
   });

   it('an earlier answer of the file system is not remembered, even in the next turn', async () => {
      let lookups = 0;
      const lstat = () => 0 === lookups++ ? Promise.reject(fsError('ENOENT')) : Promise.resolve({});
      const scripted = createScriptedDriver();
      scripted.script([gate({ ...EDIT, id: 'c1' }), gate({ ...EDIT, id: 'c2' })]);
      scripted.script([gate({ ...EDIT, id: 'c3' })]);
      const first = await begin(scripted.driver, { lstat });
      await first.turn;
      const next = createCx();
      await first.agent.prompt({ sessionId: first.sessionId, ...textParam('again') }, next);
      const titles = (cx: Cx) => requestsOf(cx).map(request => request.params.toolCall.title);
      expect(titles(first.cx)).toEqual(['Create /repo/a.ts', 'Edit /repo/a.ts']);
      expect(titles(next)).toEqual(['Edit /repo/a.ts']);
   });

   describe('with the default wiring', () => {
      const dirOf = useTempDir();

      it.each([
         ['an existing file', 'exists.txt', 'Edit'],
         ['a missing file', 'missing.txt', 'Create'],
         ['a path below a file', 'exists.txt/child', 'Edit or create'],
      ])('[H] the real file system tells %s', async (_name, name, verb) => {
         writeFile(join(dirOf(), 'exists.txt'), 'content');
         const path = join(dirOf(), name);
         const { request } = await asked({ ...EDIT, paths: [path] }, { lstat: undefined });
         expect(request.title).toBe(`${verb} ${path}`);
      });
   });
});

describe('the detail and the request carry the same fields', () => {
   it('[H] with an id, both carry five fields and the detail has no status', async () => {
      const { request, detail } = await asked(EDIT);
      expect(Object.keys(detail).sort()).toEqual(
         ['content', 'kind', 'locations', 'rawInput', 'sessionUpdate', 'title', 'toolCallId'],
      );
      expect(detail.sessionUpdate).toBe('tool_call_update');
      const { sessionUpdate, ...fields } = detail;
      expect(fields).toEqual(request);
      expect(Object.keys(request).sort())
         .toEqual(['content', 'kind', 'locations', 'rawInput', 'title', 'toolCallId']);
   });

   it('[H] for a call with no id, the card of its own carries the same fields', async () => {
      const { cx } = await runTurn([{ kind: 'execute', title: 'Run', command: 'ls' }]);
      const detail = detailsOf(cx)[0].params.update;
      const { toolCall } = requestsOf(cx)[0].params;
      expect(detail).toMatchObject({ sessionUpdate: 'tool_call', status: 'pending' });
      expect(toolCall).toMatchObject({ kind: 'execute', title: 'Run: ls' });
      const { sessionUpdate, status, ...fields } = detail;
      expect(fields).toEqual(toolCall);
   });

   it('[H] the detail retitles a card the agent announced', async () => {
      const { cx } = await runTurn([{ ...EDIT, id: 'c1' }]);
      const [card, detail] = updatesOf(cx, cardIds(cx)[0]);
      expect(card.title).toBe('Edit a.ts');
      expect(detail.title).toBe('Create /repo/a.ts');
   });

   it('the kind comes from the report, not from the card the agent announced', async () => {
      const scripted = createScriptedDriver();
      scripted.script([
         call({ id: 'c1', kind: 'read', title: 'Read a.ts' }), gate({ ...EDIT, id: 'c1' }),
      ]);
      const { cx, turn } = await begin(scripted.driver);
      await turn;
      expect(detailsOf(cx)[0].params.update.kind).toBe('edit');
      expect(requestsOf(cx)[0].params.toolCall.kind).toBe('edit');
   });
});

describe('a call that waits for the file lookup', () => {
   const starting = async (lstat: unknown, cx = createCx()) => {
      const scripted = createScriptedDriver();
      scripted.script([
         call({ id: 'c1', kind: 'edit', title: 'Edit a.ts' }), gate({ ...EDIT, id: 'c1' }),
      ]);
      return { scripted, ...await begin(scripted.driver, { cx, lstat }) };
   };

   it('[H] a cancel ends the call with no detail and no request, without waiting', async () => {
      const held = lstatHeld();
      const { agent, sessionId, cx, turn, scripted, logger } = await starting(held.lstat);
      await vi.waitFor(() => expect(held.asked).toHaveLength(1));
      await agent.cancel({ sessionId });
      await expect(turn).resolves.toEqual({ stopReason: 'cancelled' });
      held.release();
      await flush();
      expect(detailsOf(cx)).toHaveLength(0);
      expect(requestsOf(cx)).toHaveLength(0);
      expect(scripted.decisions).toEqual(['deny']);
      expect(lastTitled(cx, cardIds(cx)[0]).title).toBe('Edit a.ts - cancelled');
      const [outcome] = eventsOf(logger, 'governance_outcome').map(entry => entry.data);
      expect(outcome).toMatchObject({ action: 'deny', answeredBy: 'cancel', reason: 'cancelled' });
      expect(outcome).not.toHaveProperty('cause');
   });

   it('a lookup that never settles does not hold up the cancel', async () => {
      const { agent, sessionId, cx, turn } = await starting(() => new Promise(() => undefined));
      await flush();
      await agent.cancel({ sessionId });
      await expect(turn).resolves.toEqual({ stopReason: 'cancelled' });
      expect(requestsOf(cx)).toHaveLength(0);
   });

   it.each([
      ['rejects with a string', () => Promise.reject('boom')],
      ['throws a string', () => { throw 'boom'; }],
   ])('a lookup that %s gives an edit or create; the call is still asked', async (_name, lstat) => {
      const { request } = await asked(EDIT, { lstat });
      expect(request.title).toBe('Edit or create /repo/a.ts');
   });

   it('a call that arrives meanwhile leaves after the ask that waits', async () => {
      const held = lstatHeld();
      const cx   = createCx();
      const driver = createDriverSpy(async (_command: string, options: any) => {
         await Promise.all([
            options.onToolCall({ ...EDIT, id: 'c1' }),
            options.onToolCall({ id: 'c2', kind: 'execute', title: 'Run', command: 'ls' }),
         ]);
         return { text: '', sessionId: 'drv', toolCalls: [] };
      });
      const { turn } = await begin(driver, { cx, lstat: held.lstat });
      await vi.waitFor(() => expect(held.asked).toHaveLength(1));
      await flush();
      expect(namedTrace(cx, ['c1', 'c2'])).toEqual(['card:c1']);
      held.release();
      await turn;
      const trace = namedTrace(cx, ['c1', 'c2']);
      expect(trace.slice(0, 8)).toEqual([
         'card:c1', 'detail:c1', `text:${approvalText('Create /repo/a.ts')}`, 'request:c1',
         'card:c2', 'detail:c2', `text:${approvalText('Run: ls')}`, 'request:c2',
      ]);
      expect(trace.slice(8).sort()).toEqual(['update:c1', 'update:c2']);
   });
});
