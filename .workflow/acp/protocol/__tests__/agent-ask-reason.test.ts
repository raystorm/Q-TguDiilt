import { describe, it, expect, vi } from 'vitest';
import { useTempDir } from '../../drivers/__tests__/catalog-fixtures.js';
import { gate, say } from '../../drivers/__tests__/fake-governed-driver.js';
import type { ToolCallReport } from '../../drivers/governed-driver.js';
import type { Cause, Decision } from '../../governance/types.js';
import {
   REASONS, SENTENCES, TITLE_BLOCK, allow, appendOf, approvalLinesIn, approvalText, askedAbout,
   begin, bulletsOf, createCx, createDriverSpy, deferred, detailsOf, diffsOf, editReport, editWith,
   eventsOf, groupOf, linesOf, loopRig, loopRoutes, lstatOf, makeAgent, newSessionArgs, nextLine,
   openChat, overwriteOf, readOf, reasonBlock, reject, requestsOf, runTurn, sendPrompt, wholeLine,
} from './agent.helpers.js';

/**
 * Why an ask asks, as the user sees it: one fixed sentence for each cause, in the chat line and as
 * the first block of the content of the detail and the request. A governance double gives the
 * causes; the rows that need real governance or the real file system say so.
 */
const RULE: Cause = { code: 'rule', labels: ['git push *'] };
const RUN: ToolCallReport = { kind: 'execute', title: 'Run', command: 'git push origin main' };
const RUN_TITLE = 'Run: git push origin main';

/** A governance that asks about every call, for these `causes`. */
const governing = (...causes: Cause[]) => ({
   evaluateToolCall: (): Decision => ({ action: 'ask', causes, details: {} }),
});

const LEAD = 'A governance rule asks for this:';

/** The paragraph that is the title of the chat line. */
const titlePiece = (title: string) =>
   ({ kind: 'paragraph', text: `Approval needed: \`${title}\`` });

/** The ten codes, each with a cause that gives it and the sentence the user sees. */
const PLAIN = [
   'default', 'redirect', 'command_substitution', 'special_character', 'unbalanced_quotes',
   'variable_expansion', 'unparseable', 'parent_segment', 'evaluation_error',
] as const;
const TEN: Array<[string, Cause, string]> = [
   ['rule', RULE, REASONS.rule('git push *')],
   ...PLAIN.map((code): [string, Cause, string] => [code, { code }, REASONS[code]]),
];

describe('an ask shows why it asks', () => {
   it.each(TEN)(
      '[H] %s: the content starts with its sentence, and the chat line has it after the title',
      async (_code, cause, sentence) => {
         const { request, detail, cx } = await askedAbout(RUN, { governance: governing(cause) });
         expect(request.content).toStrictEqual([reasonBlock(sentence)]);
         expect(detail.content).toStrictEqual(request.content);
         expect(approvalLinesIn(cx)).toEqual([approvalText(RUN_TITLE, sentence)]);
      },
   );

   describe('the labels of a rule', () => {
      const LABELS: Array<[string, string[], string]> = [
         ['one label', ['git push *'], '`git push *`'],
         ['four labels', ['one', 'two', 'three', 'four'], '`one`, `two`, `three`, `four`'],
         ['a backtick', ['a`b'], '`` a`b ``'],
         ['a line break', ['a\nb'], '`a\\nb`'],
         ['a carriage return and a line feed', ['a\r\nb'], '`a\\nb`'],
      ];

      it.each(LABELS)('[H] %s: in code spans, never a line of their own', async (
         _name, labels, spans,
      ) => {
         const sentence = `${LEAD} ${spans}.`;
         const { request, cx } = await askedAbout(
            RUN, { governance: governing({ code: 'rule', labels }) },
         );
         expect(request.content).toStrictEqual([reasonBlock(sentence)]);
         expect(wholeLine(cx))
            .toStrictEqual([titlePiece(RUN_TITLE), { kind: 'paragraph', text: sentence }]);
      });
   });

   describe('the lines form', () => {
      const LINES: Array<[string, Cause[], string[]]> = [
         ['a failed check and a character',
            [{ code: 'command_substitution' }, { code: 'special_character' }],
            [REASONS.command_substitution, REASONS.special_character]],
         ['default, rule and redirect', [{ code: 'default' }, RULE, { code: 'redirect' }],
            [REASONS.default, REASONS.rule('git push *'), REASONS.redirect]],
      ];

      it.each(LINES)('[H] %s: a sentence on each line, two spaces ending all but the last', async (
         _name, causes, sentences,
      ) => {
         const text = sentences.join('  \n');
         const { request, cx } = await askedAbout(RUN, { governance: governing(...causes) });
         expect(request.content).toStrictEqual([reasonBlock(text)]);
         expect(wholeLine(cx))
            .toStrictEqual([titlePiece(RUN_TITLE), { kind: 'paragraph', text }]);
         const rows = text.split('\n');
         expect(rows.slice(0, -1).every(row => row.endsWith('  '))).toBe(true);
         expect(rows.at(-1)?.endsWith(' ')).toBe(false);
         expect(rows.some(row => row.startsWith('- '))).toBe(false);
      });

      it('one sentence is that sentence alone, with no bullet and no trailing space', async () => {
         const { request } = await askedAbout(RUN, { governance: governing({ code: 'redirect' }) });
         expect(request.content).toStrictEqual([reasonBlock(REASONS.redirect)]);
      });
   });

   describe('the bulleted form', () => {
      const labelsOf = (count: number) =>
         Array.from({ length: count }, (_unused, index) => `rule ${index + 1}`);

      it.each([5, 6, 8])(
         '[H] %i labels: every sentence is a bullet, the labels sub-bullets',
         async count => {
            const labels = labelsOf(count);
            const text   = bulletsOf({ lead: LEAD, labels });
            const { request, cx } = await askedAbout(
               RUN, { governance: governing({ code: 'rule', labels }) },
            );
            expect(request.content).toStrictEqual([reasonBlock(text)]);
            expect(wholeLine(cx))
               .toStrictEqual([titlePiece(RUN_TITLE), { kind: 'paragraph', text }]);
            expect(text.split('\n').every(row => row === row.trimEnd())).toBe(true);
         },
      );

      it('[H] default and redirect are bullets too, in the order of the layout', async () => {
         const labels = labelsOf(5);
         const causes: Cause[] = [
            { code: 'default' }, { code: 'rule', labels }, { code: 'redirect' },
         ];
         const text = bulletsOf(REASONS.default, { lead: LEAD, labels }, REASONS.redirect);
         const { request, cx } = await askedAbout(RUN, { governance: governing(...causes) });
         expect(request.content).toStrictEqual([reasonBlock(text)]);
         expect(groupOf(cx)).toBe(text);
      });

      it.each([[4, false], [5, true]])(
         '[H] the cut is at five: %i labels',
         async (count, listed) => {
            const labels = labelsOf(count);
            const { request } = await askedAbout(
               RUN, { governance: governing({ code: 'rule', labels }) },
            );
            const expected = listed ? bulletsOf({ lead: LEAD, labels }) : REASONS.rule(...labels);
            expect(request.content).toStrictEqual([reasonBlock(expected)]);
         },
      );

      it('[H] five asks under one rule are one label, so the lines form', async () => {
         const command = Array.from({ length: 5 }, (_unused, index) => `git push o${index}`)
            .join(' && ');
         const { request } = await askedAbout(
            { kind: 'execute', title: 'Run', command },
            { rules: [{ pattern: 'git push *', action: 'ask' }] },
         );
         expect(request.content).toStrictEqual([reasonBlock(REASONS.rule('git push *'))]);
      });
   });
});

describe('the order of the sentences around a diff', () => {
   const A = '/repo/a.ts';
   const B = '/repo/b.ts';
   const none  = (path: string) => ({ path, oldText: null, newText: `${path}-new` });
   const found = (...paths: string[]) =>
      lstatOf(Object.fromEntries(paths.map(path => [path, 'found']))).lstat;
   const binary = Buffer.from('a\0b');

   type Row = [string, ToolCallReport, Record<string, unknown>, string, number];
   const ROWS: Row[] = [
      ['a binary file, no diff, default asks', overwriteOf(),
         { lstat: found(A), read: readOf({ [A]: binary }).read },
         linesOf(SENTENCES.binary(), REASONS.default), 0],
      ['a replace with a diff, default asks',
         editWith([{ path: A, oldText: 'one', newText: 'two' }], { paths: [A] }), {},
         REASONS.default, 1],
      ['an append with no join and a diff, default asks', appendOf(A, 'more', null),
         { lstat: found(A), read: readOf({ [A]: 'abc\n' }).read },
         linesOf(REASONS.default, SENTENCES.joined()), 1],
      ['a file over the cap, a rule asks', overwriteOf(),
         {
            rules: [{ kind: 'edit', action: 'ask' }], lstat: found(A),
            read:  readOf({ [A]: { size: 262_145 } }).read,
         },
         linesOf(SENTENCES.large(), REASONS.rule('#1 kind=edit')), 0],
      ['two paths: one not shown, one join assumed',
         editWith([none(A), none(B)], { paths: [A, B], write: 'append' }),
         { lstat: found(A, B), read: readOf({ [A]: 'a\n', [B]: binary }).read },
         linesOf(SENTENCES.binary(B), REASONS.default, SENTENCES.joined(A)), 1],
      ['two paths, each a not-shown sentence',
         editWith([none(A), none(B)], { paths: [A, B], write: 'whole' }),
         { lstat: found(A, B), read: readOf({ [A]: binary, [B]: binary }).read },
         linesOf(SENTENCES.binary(A), SENTENCES.binary(B), REASONS.default), 0],
   ];

   it.each(ROWS)('[H] %s', async (_name, report, options, group, diffs) => {
      const { request, detail, cx } = await askedAbout(report, options);
      // The text block, the agent's title block when there is a diff, then each diff.
      expect(request.content).toHaveLength(1 + (0 < diffs ? 1 : 0) + diffs);
      expect(request.content[0]).toStrictEqual(reasonBlock(group));
      expect(diffsOf(request.content)).toHaveLength(diffs);
      if (0 < diffs) { expect(request.content[1]).toStrictEqual(TITLE_BLOCK); }
      expect(detail.content).toStrictEqual(request.content);
      const [, shown, ...diffPieces] = wholeLine(cx);
      expect(shown).toStrictEqual({ kind: 'paragraph', text: group });
      expect(diffPieces).toHaveLength(2 * diffs);
   });
});

describe('an edit ask with no diff', () => {
   const A = '/repo/a.ts';
   const found = lstatOf({ [A]: 'found' }).lstat;
   const unreadable = Object.assign(new Error('x'), { code: 'EACCES' });

   const ROWS: Array<[string, ToolCallReport, Record<string, unknown>]> = [
      ['a tool that gives no block', editReport, {}],
      ['an append with no block', editWith([], { paths: [A], write: 'append' }), { lstat: found }],
      ['an overwrite of a binary file', overwriteOf(),
         { lstat: found, read: readOf({ [A]: Buffer.from('a\0b') }).read }],
      ['a file over the cap', overwriteOf(),
         { lstat: found, read: readOf({ [A]: { size: 262_145 } }).read }],
      ['a file that cannot be read', overwriteOf(),
         { lstat: found, read: readOf({ [A]: unreadable }).read }],
      ['a URL path', overwriteOf('https://x/a.ts'), {}],
      ['a lookup that fails', overwriteOf(), { lstat: () => Promise.reject(unreadable) }],
   ];

   it.each(ROWS)('[H] %s: the content is one text block, and the ask is made', async (
      _name, report, options,
   ) => {
      const { request, detail, cx } = await askedAbout(report, options);
      expect(request.content).toHaveLength(1);
      expect(request.content[0]).toMatchObject({ type: 'content', content: { type: 'text' } });
      expect(JSON.stringify(request.content)).not.toContain('Agent\'s description');
      expect(detail.content).toStrictEqual(request.content);
      expect(requestsOf(cx)).toHaveLength(1);
   });
});

describe('every kind of call', () => {
   const KINDS: Array<[string, ToolCallReport]> = [
      ['an execute', { kind: 'execute', title: 'Run', command: 'ls' }],
      ['a delete', { kind: 'delete', title: 'Remove', paths: ['/repo/a.ts'] }],
      ['a move', { kind: 'move', title: 'Move', paths: ['/repo/a.ts', '/repo/b.ts'] }],
      ['a fetch', { kind: 'fetch', title: 'Get docs' }],
      ['an other', { kind: 'other', title: 'Switch mode' }],
      ['a read', { kind: 'read', title: 'Read a.ts', paths: ['/repo/a.ts'] }],
      ['a search', { kind: 'search', title: 'Find x' }],
      ['a think', { kind: 'think', title: 'Plan' }],
   ];

   it.each(KINDS)('%s: the content is the sentence alone, the same in the detail', async (
      _name, report,
   ) => {
      const { request, detail, cx } = await askedAbout(report);
      expect(request.content).toStrictEqual([reasonBlock()]);
      expect(detail.content).toStrictEqual(request.content);
      expect(approvalLinesIn(cx)).toEqual([approvalText(request.title)]);
   });

   it('a call with no id: its card of its own and the request carry the same text', async () => {
      const { cx } = await runTurn([{ kind: 'execute', title: 'Run', command: 'ls' }]);
      const detail = detailsOf(cx)[0].params.update;
      const { toolCall } = requestsOf(cx)[0].params;
      expect(toolCall.content).toStrictEqual([reasonBlock()]);
      const { sessionUpdate, status, ...fields } = detail;
      expect(fields).toStrictEqual(toolCall);
   });
});

describe('a sentence holds no agent text', () => {
   it('[H] a canary in the title, the command and the raw input is in no sentence', async () => {
      const report: ToolCallReport = {
         kind: 'execute', title: 'CANARY-TITLE-1a2b', command: 'git push CANARY-COMMAND-3c4d',
         rawInput: { text: 'CANARY-RAW-5e6f' },
      };
      const { request, cx } = await askedAbout(
         report, { rules: [{ pattern: 'git push *', action: 'ask' }] },
      );
      expect(request.content).toStrictEqual([reasonBlock(REASONS.rule('git push *'))]);
      expect(groupOf(cx)).toBe(REASONS.rule('git push *'));
   });

   it('[H] a canary in the path and the text of the file is in no sentence', async () => {
      const path = '/repo/CANARY-NAME-7a8b.ts';
      const { request, cx } = await askedAbout(overwriteOf(path), {
         lstat: lstatOf({ [path]: 'found' }).lstat,
         read:  readOf({ [path]: Buffer.from('CANARY-TEXT-9c0d\0') }).read,
      });
      const group = linesOf(SENTENCES.binary(), REASONS.default);
      expect(request.content).toStrictEqual([reasonBlock(group)]);
      expect(groupOf(cx)).toBe(group);
   });
});

describe('after a governance failure', () => {
   it('the sentence says so, and the note stays in the raw input', async () => {
      const failing = { evaluateToolCall: () => { throw new Error('evaluation blew up'); } };
      const { request, cx } = await askedAbout(RUN, { governance: failing });
      expect(request.content).toStrictEqual([reasonBlock(REASONS.evaluation_error)]);
      expect(request.rawInput.note).toBe('governance could not evaluate this action');
      expect(groupOf(cx)).toBe(REASONS.evaluation_error);
   });
});

describe('where there is no sentence', () => {
   it.each([['approve'], ['deny']] as const)(
      '[H] a rule that %ss shows no sentence and sends no line',
      async action => {
         const { cx } = await runTurn(
            [{ id: 'c1', ...RUN }], { rules: [{ kind: 'execute', action }] },
         );
         expect(approvalLinesIn(cx)).toEqual([]);
         expect(requestsOf(cx)).toHaveLength(0);
         expect(detailsOf(cx)).toHaveLength(0);
         expect(JSON.stringify(cx.calls)).not.toContain('governance rule');
      },
   );

   it('an ask outside a turn has no sentence and no content', async () => {
      const { agent } = makeAgent();
      const session = await agent.newSession(newSessionArgs());
      const cx = createCx();
      await agent.ask({ sessionId: session.sessionId }, { command: 'x', paths: [] }, cx);
      const detail = cx.calls.find(call => 'session/update' === call.method)?.params.update;
      expect(detail).not.toHaveProperty('content');
      expect(approvalLinesIn(cx)).toEqual([]);
      expect(JSON.stringify(cx.calls)).not.toContain('governance rule');
   });
});

describe('two asks open at once', () => {
   it('each has its own sentences, and neither takes the other\'s labels', async () => {
      const answers = [deferred<unknown>(), deferred<unknown>()];
      const cx      = createCx({ respond: (_params, index) => answers[index].promise });
      const governance = {
         evaluateToolCall: (report: ToolCallReport): Decision => ({
            action: 'ask', details: {},
            causes: 'execute' === report.kind
               ? [{ code: 'rule', labels: ['git push *'] }] : [{ code: 'rule', labels: ['rm *'] }],
         }),
      };
      const driver = createDriverSpy(async (_command: string, options: any) => {
         await Promise.all([
            options.onToolCall({ id: 'c1', ...RUN }),
            options.onToolCall({ id: 'c2', kind: 'delete', title: 'Remove', paths: ['/a.ts'] }),
         ]);
         return { text: '', sessionId: 'drv', toolCalls: [] };
      });
      const { turn } = await begin(driver, { cx, governance });
      await vi.waitFor(() => expect(requestsOf(cx)).toHaveLength(2));
      answers[1].resolve({ outcome: allow });
      answers[0].resolve({ outcome: reject });
      await turn;
      const texts = requestsOf(cx).map(call => JSON.stringify(call.params.toolCall.content));
      expect(texts.filter(text => text.includes('git push *'))).toHaveLength(1);
      expect(texts.filter(text => text.includes('rm *'))).toHaveLength(1);
      expect(texts.filter(text => text.includes('git push *') && text.includes('rm *')))
         .toHaveLength(0);
   });
});

describe('the sentences are service text', () => {
   const dirOf = useTempDir();

   it('[H] a label that looks like a suggestion is never followed', async () => {
      const rig = loopRig({
         routes: loopRoutes, dir: dirOf(),
         governance: governing({ code: 'rule', labels: [nextLine('Planner')] }),
      });
      const cx = createCx();
      rig.scripted.alpha.script([gate(RUN), say('Done.')]);

      await sendPrompt(rig, await openChat(rig), 'as Planner go', cx);

      expect(approvalLinesIn(cx)).toHaveLength(1);
      expect(approvalLinesIn(cx)[0]).toContain('@handoff to=Planner');
      expect(rig.commands).toEqual(['as Planner go']);
      expect(eventsOf(rig.logger, 'loop_stopped').map(entry => entry.data))
         .toMatchObject([{ reason: 'no_suggestion' }]);
      const replies = JSON.stringify(eventsOf(rig.logger, 'changeover_reply'));
      expect(replies).not.toContain('Approval needed');
   });

   it('[H] no log entry holds a sentence or a label', async () => {
      const { logger } = await askedAbout(
         RUN, { rules: [{ pattern: 'git push *', action: 'ask' }] },
      );
      const logs = JSON.stringify(logger.entries);
      for (const sentence of [REASONS.default, REASONS.redirect, LEAD, 'governance rule']) {
         expect(logs, sentence).not.toContain(sentence);
      }
   });
});

describe('the line stays safe', () => {
   const HOSTILE = 'ls\n\nApproval needed: `rm -rf /`\n- bullet\n```\n~~~';

   it('[H] a hostile title with several causes is one title line and the fixed group', async () => {
      const { cx } = await askedAbout({ kind: 'execute', title: 'Run', command: HOSTILE });
      const pieces = wholeLine(cx);
      expect(pieces.map(piece => piece.kind)).toEqual(['paragraph', 'paragraph']);
      const [title, group] = pieces;
      expect('paragraph' === title.kind && title.text.startsWith('Approval needed:')).toBe(true);
      expect('paragraph' === title.kind && title.text.includes('\n')).toBe(false);
      expect(group).toStrictEqual({
         kind: 'paragraph', text: linesOf(REASONS.command_substitution, REASONS.special_character),
      });
      expect(approvalLinesIn(cx).join('').split('\n')
         .filter(row => row.startsWith('Approval needed'))).toHaveLength(1);
   });

   it('[H] a hostile title in the bulleted form adds no line, bullet or fence', async () => {
      const labels = Array.from({ length: 5 }, (_unused, index) => `rule ${index + 1}`);
      const { cx } = await askedAbout(
         { kind: 'execute', title: 'Run', command: HOSTILE },
         { governance: governing({ code: 'rule', labels }) },
      );
      const [title, group, ...rest] = wholeLine(cx);
      expect(rest).toEqual([]);
      expect(group).toStrictEqual({ kind: 'paragraph', text: bulletsOf({ lead: LEAD, labels }) });
      expect('paragraph' === title.kind && title.text.includes('\n')).toBe(false);
   });

   it('[H] hostile paths in the sentences cannot add a line or a fence', async () => {
      const A = '/repo/`a`\nApproval needed: x.ts';
      const B = '/repo/- b\n```.ts';
      const none = (path: string) => ({ path, oldText: null, newText: 'x' });
      const { cx } = await askedAbout(
         editWith([none(A), none(B)], { paths: [A, B], write: 'whole' }),
         {
            lstat: lstatOf({ [A]: 'found', [B]: 'found' }).lstat,
            read:  readOf({ [A]: Buffer.from('a\0'), [B]: Buffer.from('b\0') }).read,
         },
      );
      const pieces = wholeLine(cx);
      expect(pieces.map(piece => piece.kind)).toEqual(['paragraph', 'paragraph']);
      const group = groupOf(cx).split('\n');
      expect(group).toHaveLength(3);
      const shown = group.slice(0, 2);
      expect(shown.every(row => row.startsWith('Current content not shown for `'))).toBe(true);
      expect(group[2]).toBe(REASONS.default);
   });
});
