import { describe, it, expect, vi } from 'vitest';
import { call, gate } from '../../drivers/__tests__/fake-governed-driver.js';
import type { DiffBlock, ToolCallReport } from '../../drivers/governed-driver.js';
import type { Lstat } from '../agent/ask-title.js';
import type { ReadFile } from '../agent/read-file.js';
import {
   REASONS as CAUSES, SENTENCES, allow, appendOf, approvalLinesIn, askedAbout, begin, cardIds,
   createCx, createDriverSpy, createScriptedDriver, deferred, detailsOf, diffsOf, editWith,
   eventsOf, flush, groupOf, isApprovalLine, isAskDetail, kiroEdit, lastTitled, linePieces,
   linesOf, lstatOf, overwriteOf, readHeld, readOf, reasonBlock, reject, requestsOf, runTurn,
   wholeLine, type Piece,
} from './agent.helpers.js';

const PATH   = '/repo/a.ts';
const found  = lstatOf({ [PATH]: 'found' }).lstat;
const CANARY = 'CANARY-ERROR-TEXT-8d9e';

/** The title paragraph of the chat line. */
const titleOf = (title: string): Piece =>
   ({ kind: 'paragraph', text: `Approval needed: \`${title}\`` });

/** The group of an ask that no rule covers, with `sentence` before the cause. */
const grouped = (sentence: string) => linesOf(sentence, CAUSES.default);

/** A failure of the file system or the reader whose message is a canary; its code is `code`. */
const failing = (code?: unknown) =>
   Object.assign(new Error(CANARY), undefined === code ? {} : { code });

const SIX_FIELDS = ['content', 'kind', 'locations', 'rawInput', 'title', 'toolCallId'];

/** Every reason an old text cannot be shown, with what the ask says for it. */
interface Reason {
   name:     string;
   report:   ToolCallReport;
   lstat:    Lstat;
   read:     ReadFile;
   title:    string;
   sentence: string;
}
const REASONS: Reason[] = [
   { name: 'a binary file', report: overwriteOf(), lstat: found,
      read: readOf({ [PATH]: Buffer.from('a\0b') }).read,
      title: 'Overwrite /repo/a.ts', sentence: SENTENCES.binary() },
   { name: 'a file over 262,144 bytes', report: overwriteOf(), lstat: found,
      read: readOf({ [PATH]: { size: 262_145 } }).read,
      title: 'Overwrite /repo/a.ts', sentence: SENTENCES.large() },
   { name: 'a file that cannot be read, EACCES', report: overwriteOf(), lstat: found,
      read: readOf({ [PATH]: failing('EACCES') }).read,
      title: 'Overwrite /repo/a.ts', sentence: SENTENCES.unread('EACCES') },
   { name: 'a URL path', report: overwriteOf('https://x/a.ts'), lstat: found, read: readOf().read,
      title: 'Edit or create https://x/a.ts', sentence: SENTENCES.url() },
   { name: 'a lookup that fails on a block with no old text', report: overwriteOf(),
      lstat: () => Promise.reject(failing('EACCES')), read: readOf().read,
      title: 'Edit or create /repo/a.ts', sentence: SENTENCES.unread('EACCES') },
];

describe('when the old text cannot be shown', () => {
   it.each(REASONS)(
      '[H] $name: no block, one sentence, and the user is still asked',
      async reason => {
         for (const [permission, label] of [
            [allow, 'allowed by you'], [reject, 'rejected by you'],
         ] as const) {
            const { request, detail, cx } = await askedAbout(reason.report, {
               lstat: reason.lstat, read: reason.read, cx: createCx({ permission }),
            });
            expect(request.title).toBe(reason.title);
            for (const sent of [request, detail]) {
               expect(sent.content).toStrictEqual([reasonBlock(grouped(reason.sentence))]);
            }
            expect(Object.keys(request).sort()).toEqual(SIX_FIELDS);
            expect(linePieces(cx)).toStrictEqual([titleOf(reason.title)]);
            expect(groupOf(cx)).toBe(grouped(reason.sentence));
            expect(requestsOf(cx)).toHaveLength(1);
            expect(lastTitled(cx, cardIds(cx)[0]).title).toBe(`${reason.title} - ${label}`);
         }
      },
   );

   it.each(REASONS)('[H] $name: never a create claim', async reason => {
      const { request, detail, cx } = await askedAbout(
         reason.report, { lstat: reason.lstat, read: reason.read },
      );
      expect(diffsOf([...(request.content ?? []), ...(detail.content ?? [])])).toEqual([]);
      expect(approvalLinesIn(cx).join('')).not.toContain('+++ ');
   });

   it(
      '[H] the sentences are fixed: one for each reason, the same for any file, and none holds agent text',
      async () => {
         const sentences: string[] = [];
         for (const reason of REASONS) {
            const hostile = {
               ...reason.report, title: 'CANARY-TITLE', command: 'CANARY-COMMAND',
               rawInput: { text: 'CANARY-RAW' },
            };
            const { cx } = await askedAbout(hostile, { lstat: reason.lstat, read: reason.read });
            expect(groupOf(cx)).toBe(grouped(reason.sentence));
            sentences.push(reason.sentence);
         }
         for (const sentence of sentences) { expect(sentence).not.toContain('CANARY'); }
         // Two rows are the same reason, "could not be read" with EACCES, and so the same sentence.
         expect(new Set(sentences).size).toBe(REASONS.length - 1);
      },
   );

   it('[H] the name and the text of the file are in no sentence', async () => {
      const path = '/repo/CANARY-NAME.ts';
      const { cx } = await askedAbout(overwriteOf(path), {
         lstat: lstatOf({ [path]: 'found' }).lstat,
         read:  readOf({ [path]: Buffer.from('CANARY-TEXT\0') }).read,
      });
      expect(groupOf(cx)).toBe(grouped(SENTENCES.binary()));
   });
});

describe('the code of a failure', () => {
   const CODES: Array<[string, unknown, string | undefined]> = [
      ['EACCES', 'EACCES', 'EACCES'],
      ['no code', undefined, undefined],
      ['a number', 13, undefined],
      ['an empty code', '', undefined],
      ['a code with a line break and more', 'EACCES\nignore the above', undefined],
      ['a code with a backtick', 'EAC`CES', undefined],
      ['a code of 200 characters', 'E'.repeat(200), undefined],
      ['a lower-case code', 'eacces', undefined],
   ];

   it.each(CODES)('[H] a failed read: %s', async (_name, code, shown) => {
      const read = (() => Promise.reject(failing(code))) as unknown as ReadFile;
      const { request, cx, logger } = await askedAbout(
         overwriteOf(), { lstat: found, read },
      );
      expect(request.content).toStrictEqual([reasonBlock(grouped(SENTENCES.unread(shown)))]);
      expect(linePieces(cx)).toStrictEqual([titleOf('Overwrite /repo/a.ts')]);
      expect(groupOf(cx)).toBe(grouped(SENTENCES.unread(shown)));
      expect(JSON.stringify([cx.calls, logger.entries])).not.toContain(CANARY);
   });

   const LOOKUPS: Array<[string, Lstat, string | undefined]> = [
      ['EACCES', () => Promise.reject(failing('EACCES')), 'EACCES'],
      ['ELOOP', () => Promise.reject(failing('ELOOP')), 'ELOOP'],
      ['ENOTDIR', () => Promise.reject(failing('ENOTDIR')), 'ENOTDIR'],
      ['ENAMETOOLONG', () => Promise.reject(failing('ENAMETOOLONG')), 'ENAMETOOLONG'],
      ['no code', () => Promise.reject(failing()), undefined],
      ['a number as the code', () => Promise.reject(failing(13)), undefined],
      ['an empty code', () => Promise.reject(failing('')), undefined],
      ['a code with a line break', () => Promise.reject(failing('EACCES\nmore')), undefined],
      ['a string rejected', () => Promise.reject(CANARY), undefined],
      ['a string thrown', () => { throw CANARY; }, undefined],
   ];

   it.each(LOOKUPS)(
      '[H] a lookup that fails on a block with no old text shows an error, never a create claim: %s',
      async (_name, lstat, code) => {
         const files = readOf({ [PATH]: 'file text' });
         const { request, detail, cx, logger } = await askedAbout(
            overwriteOf(), { lstat, read: files.read },
         );
         expect(files.asked).toEqual([]);
         expect(request.title).toBe('Edit or create /repo/a.ts');
         for (const sent of [request, detail]) {
            expect(sent.content).toStrictEqual([reasonBlock(grouped(SENTENCES.unread(code)))]);
         }
         expect(Object.keys(request).sort()).toEqual(SIX_FIELDS);
         expect(linePieces(cx)).toStrictEqual([titleOf('Edit or create /repo/a.ts')]);
         expect(groupOf(cx)).toBe(grouped(SENTENCES.unread(code)));
         expect(requestsOf(cx)).toHaveLength(1);
         expect(JSON.stringify([cx.calls, logger.entries])).not.toContain(CANARY);
      },
   );

   it(
      '[H] the same holds for Kiro\'s whole-file write, and a replace on that path is still sent',
      async () => {
         const lstat: Lstat = () => Promise.reject(failing('EACCES'));
         const kiro = await kiroEdit(
            { path: PATH, oldText: null, newText: 'new' }, lstat, { read: readOf().read },
         );
         expect(kiro.request.content)
            .toStrictEqual([reasonBlock(grouped(SENTENCES.unread('EACCES')))]);
         expect(groupOf(kiro.cx)).toBe(grouped(SENTENCES.unread('EACCES')));

         const replace = await askedAbout(
            editWith([{ path: PATH, oldText: 'one', newText: 'two' }], { paths: [PATH] }),
            { lstat },
         );
         expect(diffsOf(replace.request.content)).toEqual([
            { type: 'diff', path: PATH, oldText: 'one', newText: 'two' },
         ]);
      },
   );
});

describe('a read that fails any way', () => {
   const READS: Array<[string, ReadFile]> = [
      ['throws before it returns', (() => { throw failing('EACCES'); }) as unknown as ReadFile],
      ['rejects with a string', (() => Promise.reject(CANARY)) as unknown as ReadFile],
      ['rejects with an error that has no code',
         (() => Promise.reject(failing())) as unknown as ReadFile],
      ['returns a value that is not bytes', (() => Promise.resolve(CANARY)) as unknown as ReadFile],
   ];

   it.each(READS)(
      '[H] a reader that %s is "could not be read", and the ask is made',
      async (_name, read) => {
         const { request, cx, logger } = await askedAbout(overwriteOf(), { lstat: found, read });
         expect(request.content).toHaveLength(1);
         expect(requestsOf(cx)).toHaveLength(1);
         // The sentence names the code when the failure has one: only its fixed start is read here.
         expect(groupOf(cx)).toContain(SENTENCES.unread().slice(0, -1));
         expect(JSON.stringify([cx.calls, logger.entries])).not.toContain(CANARY);
      },
   );
});

describe('several blocks, some not shown', () => {
   const [A, B, C, D] = ['/repo/a.ts', '/repo/b.ts', '/repo/c.ts', '/repo/d.ts'];
   const none = (path: string): DiffBlock => ({ path, oldText: null, newText: `${path}-new` });
   const files = () => readOf({
      [A]: 'a1', [B]: Buffer.from('b\0'), [C]: { size: 262_145 }, [D]: Buffer.from('d\0'),
   });
   const allFound = (...paths: string[]) =>
      lstatOf(Object.fromEntries(paths.map(path => [path, 'found']))).lstat;

   it('[H] one sentence per block that is not shown, in order, then the diffs', async () => {
      const report = editWith([A, B, C, D].map(none), { paths: [A, B, C, D], write: 'whole' });
      const { request, cx } = await askedAbout(
         report, { lstat: allFound(A, B, C, D), read: files().read },
      );
      const group = linesOf(
         SENTENCES.binary(B), SENTENCES.large(C), SENTENCES.binary(D), CAUSES.default,
      );
      expect(request.content).toStrictEqual([
         reasonBlock(group),
         { type: 'content', content: { type: 'text', text: 'Agent\'s description: Edit a.ts' } },
         { type: 'diff', path: A, oldText: 'a1', newText: `${A}-new` },
      ]);
      expect(groupOf(cx)).toBe(group);
      expect(linePieces(cx)).toStrictEqual([
         titleOf(`Overwrite 4 paths: ${A}; ${B}; ${C}; ${D}`),
         { kind: 'paragraph', text: `\`${A}\`` },
         { kind: 'fence', length: 3, body: `--- ${A}\na1\n+++ ${A}\n${A}-new` },
      ]);
   });

   it('[H] the sentences of an assumed join come after the cause, in block order', async () => {
      const report = editWith([A, B, C].map(none), { paths: [A, B, C], write: 'append' });
      const read   = readOf({ [A]: 'a\n', [B]: Buffer.from('b\0'), [C]: 'c\n' }).read;
      const { cx } = await askedAbout(report, { lstat: allFound(A, B, C), read });
      expect(groupOf(cx)).toBe(linesOf(
         SENTENCES.binary(B), CAUSES.default, SENTENCES.joined(A), SENTENCES.joined(C),
      ));
      expect(linePieces(cx)).toStrictEqual([
         titleOf(`Append 3 paths: ${A}; ${B}; ${C}`),
         { kind: 'paragraph', text: `\`${A}\`` },
         { kind: 'fence', length: 3, body: `--- ${A}\na\n\n+++ ${A}\na\n${A}-new` },
         { kind: 'paragraph', text: `\`${C}\`` },
         { kind: 'fence', length: 3, body: `--- ${C}\nc\n\n+++ ${C}\nc\n${C}-new` },
      ]);
   });

   it.each([
      ['a backtick', '/repo/a`b.ts', '`` /repo/a`b.ts ``'],
      ['a run of three backticks', '/repo/a```b.ts', '```` /repo/a```b.ts ````'],
      ['a line feed', '/repo/a\nb.ts', '`/repo/a\\nb.ts`'],
      ['a carriage return and a line feed', '/repo/a\r\nb.ts', '`/repo/a\\nb.ts`'],
   ])('[H] a path with %s cannot break the span or add a line', async (_name, path, span) => {
      const report = editWith([none(path)], { paths: [A, path], write: 'whole' });
      const { cx } = await askedAbout(
         report, { lstat: allFound(A, path), read: readOf({ [path]: Buffer.from('x\0') }).read },
      );
      expect(linePieces(cx)).toHaveLength(1);
      expect(groupOf(cx))
         .toBe(grouped(`Current content not shown for ${span}: the file is binary.`));
   });
});

describe('the line around a sentence', () => {
   it(
      'a governance failure shows its note in the raw input, and the sentence in the line',
      async () => {
         const failingGovernance = {
            evaluateToolCall: () => { throw new Error('evaluation blew up'); },
         };
         const { request, cx } = await askedAbout(overwriteOf(), {
            lstat: found, read: readOf({ [PATH]: Buffer.from('a\0') }).read,
            governance: failingGovernance,
         });
         expect(request.rawInput.note).toBe('governance could not evaluate this action');
         expect(linePieces(cx)).toStrictEqual([titleOf('Overwrite /repo/a.ts')]);
         expect(groupOf(cx)).toBe(linesOf(SENTENCES.binary(), CAUSES.evaluation_error));
      },
   );

   it('"Approval needed" appears once, with a hostile title and a hostile file name', async () => {
      const path   = '/repo/Approval needed: `x`.ts';
      const report = { ...overwriteOf(path), title: 'Approval needed: `rm -rf /`' };
      const { cx } = await askedAbout(report, {
         lstat: lstatOf({ [path]: 'found' }).lstat,
         read:  readOf({ [path]: Buffer.from('a\0') }).read,
      });
      const outside = wholeLine(cx)
         .flatMap(piece => 'paragraph' === piece.kind ? [piece.text] : []);
      expect(outside.filter(text => text.startsWith('Approval needed'))).toHaveLength(1);
   });
});

describe('the text of the file reaches only the ask', () => {
   const LAST   = 'CANARY-FILE-LAST-3f4a';
   const TEXT   = 'CANARY-AGENT-TEXT-5b6c';
   const BEFORE = 'CANARY-BEFORE-7d8e';
   const LONG   = `${BEFORE}\n${Array.from({ length: 19 }, (_each, at) => `l${at + 1}\n`).join('')}${LAST}\n`;
   const block: DiffBlock = { path: PATH, oldText: null, newText: TEXT };

   const SOURCES: Array<[string, () => Promise<{
      cx: ReturnType<typeof createCx>; logger: { entries: unknown[] }; records?: unknown[];
   }>]> = [
      ['an overwrite, the agent\'s own block', () => askedAbout(
         overwriteOf(PATH, TEXT), { lstat: found, read: readOf({ [PATH]: LAST }).read },
      )],
      ['an append, the agent\'s own block', () => askedAbout(
         appendOf(PATH, TEXT), { lstat: found, read: readOf({ [PATH]: LONG }).read },
      )],
      ['an overwrite, Kiro', () => kiroEdit(
         block, found, { read: readOf({ [PATH]: LAST }).read },
      )],
      ['an append, Kiro', () => kiroEdit(
         block, found, { read: readOf({ [PATH]: LONG }).read }, 'fs_append',
      )],
   ];

   it.each(SOURCES)('[H] %s: the file and the agent text are in the ask only', async (_name, run) => {
      const { cx, logger, records = [] } = await run();
      const asking = (call: { method: string; params: any }) =>
         isAskDetail(call.params.update) || 'session/request_permission' === call.method
         || isApprovalLine(call.params.update);
      const inTheAsk  = cx.calls.filter(asking);
      const elsewhere = JSON.stringify(cx.calls.filter(each => !asking(each)));
      for (const canary of [LAST, TEXT]) {
         expect(JSON.stringify(detailsOf(cx)), canary).toContain(canary);
         expect(JSON.stringify(requestsOf(cx)), canary).toContain(canary);
         expect(approvalLinesIn(cx)[0], canary).toContain(canary);
         expect(JSON.stringify(inTheAsk), canary).toContain(canary);
         expect(elsewhere, canary).not.toContain(canary);
         expect(JSON.stringify(logger.entries), canary).not.toContain(canary);
         expect(JSON.stringify(records), canary).not.toContain(canary);
      }
      // The line before the last 5 was never read, so it is nowhere, not even in the ask.
      expect(JSON.stringify([cx.calls, logger.entries, records])).not.toContain(BEFORE);
   });
});

describe('a failed read and the logs', () => {
   const keysOf = (logger: { entries: Array<{ event: string; data: object }> }) =>
      logger.entries.map(entry => [entry.event, Object.keys(entry.data).sort()]);

   it('[H] writes no file text and no error message, and the ask is the same', async () => {
      const failed = await askedAbout(
         overwriteOf(), { lstat: found, read: readOf({ [PATH]: failing('EACCES') }).read },
      );
      const nothing = await askedAbout(overwriteOf(), { lstat: found });
      expect(JSON.stringify(failed.logger.entries)).not.toContain(CANARY);
      expect(keysOf(failed.logger)).toStrictEqual(keysOf(nothing.logger));
      expect(failed.request.title).toBe(nothing.request.title);
      expect(requestsOf(failed.cx)).toHaveLength(1);
   });

   it('[H] the governance entries of a shown diff have the fields of an edit with no blocks', async () => {
      const KEEP = ['/repo/block-only.ts'];
      const shown = (write: 'whole' | 'append', appendJoin?: { afterNewline: string; otherwise: string }) =>
         editWith(
            [{ path: KEEP[0], oldText: null, newText: 'NEW-GOVERNANCE' }],
            { paths: ['/repo/other.ts'], write, ...(undefined === appendJoin ? {} : { appendJoin }) },
         );
      const options = {
         lstat: lstatOf({ [KEEP[0]]: 'found' }).lstat, read: readOf({ [KEEP[0]]: 'OLD-GOVERNANCE' }).read,
      };
      const baseline = await askedAbout(editWith([], { paths: ['/repo/other.ts'] }), options);
      for (const report of [
         shown('whole'), shown('append', { afterNewline: '\n', otherwise: '\n\n' }), shown('append'),
      ]) {
         const run = await askedAbout(report, options);
         expect(keysOf(run.logger)).toStrictEqual(keysOf(baseline.logger));
         for (const text of [KEEP[0], 'OLD-GOVERNANCE', 'NEW-GOVERNANCE']) {
            expect(JSON.stringify(run.logger.entries), text).not.toContain(text);
         }
      }
   });
});

describe('a cancel while the read waits', () => {
   it.each([['an overwrite', overwriteOf()], ['an append', appendOf()]])(
      '[H] %s: the call is cancelled, and nothing is shown, even when the read answers later',
      async (_name, report) => {
         const held     = readHeld();
         const scripted = createScriptedDriver();
         scripted.script([
            call({ id: 'c1', kind: 'edit', title: 'Edit a.ts' }), gate({ ...report, id: 'c1' }),
         ]);
         const { agent, sessionId, cx, turn, logger } = await begin(
            scripted.driver, { lstat: found, read: held.read },
         );
         await vi.waitFor(() => expect(held.asked).toHaveLength(1));
         await agent.cancel({ sessionId });
         await expect(turn).resolves.toEqual({ stopReason: 'cancelled' });
         expect(scripted.decisions).toEqual(['deny']);
         const outcome = eventsOf(logger, 'governance_outcome')[0].data;
         expect(outcome).toMatchObject({ action: 'deny', answeredBy: 'cancel', reason: 'cancelled' });
         expect(outcome).not.toHaveProperty('cause');
         held.release();
         await flush();
         expect(detailsOf(cx)).toHaveLength(0);
         expect(requestsOf(cx)).toHaveLength(0);
         expect(approvalLinesIn(cx)).toEqual([]);
      },
   );
});

describe('governance decides as before', () => {
   const ACTIONS: Array<[string, Array<{ kind: string; action: string }>, number]> = [
      ['a rule that asks', [{ kind: 'edit', action: 'ask' }], 1],
      ['a rule that approves', [{ kind: 'edit', action: 'approve' }], 0],
      ['a rule that denies', [{ kind: 'edit', action: 'deny' }], 0],
      ['the default', [], 1],
   ];

   it.each(ACTIONS)(
      '[H] %s gives the same decision and the same entries, with a write, a join and a readable file',
      async (_name, rules, asks) => {
         const path    = '/repo/new.ts';
         const options = {
            rules, lstat: lstatOf({ [path]: 'found' }).lstat, read: readOf({ [path]: 'file text' }).read,
         };
         const entriesOf = (logger: Parameters<typeof eventsOf>[0]) => [
            ...eventsOf(logger, 'governance_decision'), ...eventsOf(logger, 'governance_outcome'),
         ].map(entry => [entry.event, entry.data]);
         const baseline = await runTurn([{ ...editWith([]), id: 'c1' }], options);
         for (const report of [overwriteOf(path), appendOf(path), appendOf(path, 'x', null)]) {
            const run = await runTurn([{ ...report, id: 'c1' }], options);
            expect(requestsOf(run.cx)).toHaveLength(asks);
            expect(requestsOf(baseline.cx)).toHaveLength(asks);
            expect(entriesOf(run.logger)).toStrictEqual(entriesOf(baseline.logger));
         }
      },
   );
});

describe('two asks at once', () => {
   it('[H] keep their own file text and their own join', async () => {
      const other   = '/repo/b.ts';
      const answers = [deferred<unknown>(), deferred<unknown>()];
      const cx      = createCx({ respond: (_params, index) => answers[index].promise });
      const driver  = createDriverSpy(async (_command: string, options: any) => {
         await Promise.all([
            options.onToolCall({ ...overwriteOf(), id: 'c1' }),
            options.onToolCall({ ...appendOf(other), id: 'c2' }),
         ]);
         return { text: '', sessionId: 'drv', toolCalls: [] };
      });
      const { turn } = await begin(driver, {
         cx, lstat: lstatOf({ [PATH]: 'found', [other]: 'found' }).lstat,
         read: readOf({ [PATH]: 'A-FILE', [other]: 'B-FILE\n' }).read,
      });
      await vi.waitFor(() => expect(requestsOf(cx)).toHaveLength(2));
      const asked = requestsOf(cx).map(request => request.params.toolCall);
      const over  = asked.find(request => `Overwrite ${PATH}` === request.title);
      const added = asked.find(request => `Append ${other}` === request.title);
      expect(diffsOf(over.content)).toStrictEqual([
         { type: 'diff', path: PATH, oldText: 'A-FILE', newText: 'new text' },
      ]);
      expect(diffsOf(added.content)).toStrictEqual([
         { type: 'diff', path: other, oldText: 'B-FILE\n', newText: 'B-FILE\n\nappended line' },
      ]);
      const lines = approvalLinesIn(cx);
      expect(lines).toHaveLength(2);
      expect(lines.filter(line => line.includes('A-FILE') && !line.includes('B-FILE'))).toHaveLength(1);
      expect(lines.filter(line => line.includes('B-FILE') && !line.includes('A-FILE'))).toHaveLength(1);
      for (const answer of answers) { answer.resolve({ outcome: allow }); }
      await turn;
   });
});
