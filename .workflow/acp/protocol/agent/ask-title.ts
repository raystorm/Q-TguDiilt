/**
 * The title of an approval request: what the user is asked to approve, made by the service from
 * the report's own fields, so nothing the agent writes can pose as the action. Only an `edit`
 * looks at the file system: it resolves each path against the service's working folder, looks it
 * up, and from the answer and the kind of write says Create, Edit, Overwrite or Append, and tells
 * a create claim of a diff from an overwrite. A URL path is never looked up or resolved. The chat
 * line that repeats the title and shows the diff before the request lives here too, so the two
 * cannot drift apart.
 */
import { isAbsolute, resolve } from 'node:path';
import type { DiffBlock, ToolCallReport } from '../../drivers/governed-driver.js';
import { paragraph } from './loop-stops.js';
import { errorCode } from './read-file.js';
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

/** What a lookup found: the path exists, does not, or could not be judged (a failure, or a URL). */
export interface Looked {
   answer: 'found' | 'missing' | 'unknown';
   /** The path is a URL, which is neither looked up nor resolved. */
   url:    boolean;
   /** The code of the failure, when it is a system code. */
   code?:  string;
}

/** A scheme and `://`, or `file:` in any letter case, at the very start: the path is not trimmed. */
const URL_PATH = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|[Ff][Ii][Ll][Ee]:)/;

export const isUrlPath = (path: string) => URL_PATH.test(path);

/**
 * The path as the file system sees it: a URL or an absolute path as given, a relative path
 * against `cwd`. A URL is told before anything is resolved, because resolving it would give a
 * wrong but plausible `<cwd>/file:/x`.
 */
export const resolvedPath = (path: string, cwd: string) =>
   isUrlPath(path) || isAbsolute(path) ? path : resolve(cwd, path);

/**
 * An `Lstat` that remembers its answer for each path, the rejection too, so one ask looks a path
 * up once for the title and the blocks together. A throw before it returns is a rejection. It is
 * asked with resolved paths, so two spellings of one path are one lookup.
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

/**
 * Looks `path` up, resolved against `cwd`. A URL is not asked about: it is `unknown`, and flagged.
 * `missing` is the error code `ENOENT` and nothing else; any other failure is `unknown`, with its
 * code when it is a system code. The error's message is never kept.
 */
export async function lookup(path: string, lstat: Lstat, cwd: string): Promise<Looked> {
   if (isUrlPath(path)) { return { answer: 'unknown', url: true }; }
   try { await lstat(resolvedPath(path, cwd)); return { answer: 'found', url: false }; }
   catch (err) {
      if ('ENOENT' === (err as { code?: unknown } | null)?.code) { return { answer: 'missing', url: false }; }
      const code = errorCode(err);
      return undefined === code ? { answer: 'unknown', url: false } : { answer: 'unknown', url: false, code };
   }
}

/**
 * The verb for one path, from the write and what the lookup found. An append is an Append found
 * or missing. A path that cannot be judged says so. Only a whole-file write of a path that exists
 * is an Overwrite; a replace, and a call that reports no write, keep Edit and Create.
 */
function verbOf(write: ToolCallReport['write'], looked: Looked): string {
   if ('unknown' === looked.answer) { return 'Edit or create'; }
   if ('append' === write) { return 'Append'; }
   if ('missing' === looked.answer) { return 'Create'; }
   return 'whole' === write ? 'Overwrite' : 'Edit';
}

/** The verb that every path has, otherwise the one that says it cannot tell. */
function verbOfAll(write: ToolCallReport['write'], all: Looked[]): string {
   const verbs = all.map(each => verbOf(write, each));
   return verbs.every(each => verbs[0] === each) ? verbs[0] : 'Edit or create';
}

/** The verb once, with a count when several paths follow it. */
const list = (verb: string, paths: string[]) =>
   1 === paths.length
      ? `${verb} ${paths[0]}` : `${verb} ${paths.length} paths: ${paths.join('; ')}`;

/**
 * The title for a report. Never throws and never rejects. The agent's title is quoted only for the
 * kinds that have nothing else to say what they do; for an edit, delete, move or execute it is
 * not used. The write the report names picks the verb of an edit and of nothing else.
 * "no details given" and "no description given" only follow a governance failure, which asks
 * about a report that governance never checked.
 */
export async function askTitle(report: ToolCallReport, lstat: Lstat, cwd: string): Promise<string> {
   const { kind } = report;
   const paths    = usablePaths(report);
   if ('edit' === kind) {
      if (0 === paths.length) { return 'Edit (no details given)'; }
      const all = await Promise.all(paths.map(path => lookup(path, lstat, cwd)));
      return list(verbOfAll(report.write, all), paths);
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
export function codeSpan(text: string): string {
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
 * its own, then the group of sentences that say why the call asks (one block: a paragraph of
 * lines, or a bulleted list), then each diff block to be sent. The title and the paths may hold
 * what an agent wrote, so none can start a second line (each line break is shown as the two
 * characters `\n`) and no backtick closes a span or a fence early. The group holds only fixed
 * words, the labels of the rules that asked, an error code that passed the code rule, and a path,
 * each in a code span.
 */
export function approvalLine(title: string, group?: string, blocks: DiffBlock[] = []) {
   return textUpdate(
      paragraph(`Approval needed: ${codeSpan(title)}`)
      + (undefined === group ? '' : paragraph(group))
      + blocks.map(diffParagraphs).join(''),
   );
}
