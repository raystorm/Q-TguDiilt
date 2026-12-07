/**
 * The title of an approval request: what the user is asked to approve, made by the service from
 * the report's own fields, so nothing the agent writes can pose as the action. Only an `edit`
 * looks at the file system, and only to tell Create from Edit, and a create claim of a diff from
 * an overwrite. The chat line that repeats the title and shows the diff before the request lives
 * here too, so the two cannot drift apart.
 */
import { isAbsolute } from 'node:path';
import type { DiffBlock, ToolCallReport } from '../../drivers/governed-driver.js';
import { paragraph } from './loop-stops.js';
import { textUpdate } from './turn.js';

/** Resolves when the path exists, rejects when it does not. `lstat` of `node:fs/promises` fits. */
export type Lstat = (path: string) => Promise<unknown>;

/** What a kind that has only the agent's description is called before it. */
const LABELS = {
   fetch: 'Fetch', other: 'Other tool', read: 'Read', search: 'Search', think: 'Think',
} as const;

/** Text with a character other than white space. Anything else is not shown. */
export const isText = (value: unknown): value is string =>
   'string' === typeof value && '' !== value.trim();

/** The paths of a report that can be shown, as the agent gave them, in order. */
export const usablePaths = (report: ToolCallReport): string[] =>
   (report.paths ?? []).filter(isText);

export type Presence = 'found' | 'missing' | 'unknown';

/**
 * An `Lstat` that remembers its answer for each path, the rejection too, so one ask looks a path
 * up once for the title and the blocks together. A throw before it returns is a rejection.
 */
export function onceLookup(lstat: Lstat): Lstat {
   const answers = new Map<string, Promise<unknown>>();
   return path => {
      let answer = answers.get(path);
      if (undefined === answer) {
         answer = new Promise(resolve => resolve(lstat(path)));
         answers.set(path, answer);
      }
      return answer;
   };
}

/** A relative path is not looked up: the answer would depend on the service's folder. */
export async function presence(path: string, lstat: Lstat): Promise<Presence> {
   if (!isAbsolute(path)) { return 'unknown'; }
   try { await lstat(path); return 'found'; }
   catch (err) {
      return 'ENOENT' === (err as { code?: unknown } | null)?.code ? 'missing' : 'unknown';
   }
}

/** Create when every path is missing, Edit when every path exists, otherwise it cannot tell. */
function verbOf(all: Presence[]): string {
   if (all.every(each => 'missing' === each)) { return 'Create'; }
   return all.every(each => 'found' === each) ? 'Edit' : 'Edit or create';
}

/** The verb once, with a count when several paths follow it. */
const list = (verb: string, paths: string[]) =>
   1 === paths.length
      ? `${verb} ${paths[0]}` : `${verb} ${paths.length} paths: ${paths.join('; ')}`;

/**
 * The title for a report. Never throws and never rejects. The agent's title is quoted only for the
 * kinds that have nothing else to say what they do; for an edit, delete, move or execute it is
 * not used.
 * "no details given" and "no description given" only follow a governance failure, which asks
 * about a report that governance never checked.
 */
export async function askTitle(report: ToolCallReport, lstat: Lstat): Promise<string> {
   const { kind } = report;
   const paths    = usablePaths(report);
   if ('edit' === kind) {
      if (0 === paths.length) { return 'Edit (no details given)'; }
      return list(verbOf(await Promise.all(paths.map(path => presence(path, lstat)))), paths);
   }
   if ('delete' === kind) {
      return 0 < paths.length ? list('Delete', paths) : 'Delete (no details given)';
   }
   if ('move' === kind) {
      return 0 < paths.length ? `Move: ${paths.join(', ')}` : 'Move (no details given)';
   }
   if ('execute' === kind) {
      return isText(report.command) ? `Run: ${report.command}` : 'Run (no details given)';
   }
   const label = LABELS[kind];
   return isText(report.title)
      ? `${label} (agent's description: "${report.title}")` : `${label} (no description given)`;
}

/** Every kind of line break a title can hold. */
const LINE_BREAKS = /\r\n|[\r\n\u2028\u2029]/g;

/**
 * The longest run of backticks in `text`. Counted in a loop: spreading the matches into
 * `Math.max` overflows the stack on a very long text.
 */
function longestRun(text: string): number {
   let longest = 0;
   for (const run of text.matchAll(/`+/g)) { longest = Math.max(longest, run[0].length); }
   return longest;
}

/** The text on one line: each line break is shown as the two characters `\n`. */
const oneLine = (text: string) => text.replace(LINE_BREAKS, '\\n');

/**
 * The text in a markdown code span that it cannot close early: the fence is one backtick longer
 * than the longest run in the text.
 */
function codeSpan(text: string): string {
   const shown   = oneLine(text);
   const longest = longestRun(shown);
   const fence   = '`'.repeat(longest + 1);
   const pad     = 0 < longest ? ' ' : '';
   return `${fence}${pad}${shown}${pad}${fence}`;
}

/**
 * One block of the line: its path as a paragraph of its own, then its change in a fenced block
 * (the old text and the new text for a replace, the new text alone for a create claim). The fence
 * is one backtick longer than the longest run in the body, and at least three, so the text cannot
 * close it. A blank line follows, so the next path is a paragraph of its own.
 */
function diffParagraphs(block: DiffBlock): string {
   const path  = oneLine(block.path);
   const body  = null === block.oldText
      ? `+++ ${path}\n${block.newText}`
      : `--- ${path}\n${block.oldText}\n+++ ${path}\n${block.newText}`;
   const fence = '`'.repeat(Math.max(3, longestRun(body) + 1));
   return `${codeSpan(block.path)}\n\n${fence}\n${body}\n${fence}\n\n`;
}

/**
 * The chat line before an approval request: the title in a markdown code span, as a paragraph of
 * its own, then each diff block to be sent. The title and the paths may hold what an agent wrote,
 * so none can start a second line (each line break is shown as the two characters `\n`) and no
 * backtick closes a span or a fence early.
 */
export function approvalLine(title: string, blocks: DiffBlock[] = []) {
   return textUpdate(
      paragraph(`Approval needed: ${codeSpan(title)}`) + blocks.map(diffParagraphs).join(''),
   );
}
