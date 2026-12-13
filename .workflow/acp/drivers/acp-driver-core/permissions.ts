/**
 * Permission mapping for the ACP driver core: what the agent's stream says
 * about a tool call, the report governance evaluates when the agent asks
 * permission, and the option that answers the request. Nothing here depends
 * on which agent is behind the connection.
 */
import type {
   PermissionOption,
   RequestPermissionResponse,
   ToolCallContent,
   ToolCallLocation,
   ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import type {
   DiffBlock, ToolCallDecision, ToolCallKind, ToolCallReport, ToolCallStatus, TurnUpdate,
} from '../governed-driver.js';
import type { AcpPolicy } from './types.js';

/** The kinds a report may carry. Any other kind the agent names is `other`. */
const KINDS: ReadonlySet<string> = new Set<ToolCallKind>([
   'read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'think', 'other',
]);

/** Kinds that run without a request and are not worth a log entry. */
const UNGATED: ReadonlySet<ToolCallKind> = new Set<ToolCallKind>(['read', 'search', 'think']);

/** What the stream has said about one tool call so far. */
interface CallRecord {
   kind?:      string;
   title?:     string;
   content?:   readonly ToolCallContent[];
   locations?: readonly ToolCallLocation[];
   rawInput?:  unknown;
   /** True once the stream has shown the call in progress or completed. */
   ran:        boolean;
}

/** A tool call that ran without a permission request. */
export interface UnrequestedCall {
   toolCallId: string;
   kind:       ToolCallKind;
   paths:      string[];
}

/**
 * The tool calls of one turn, as the agent's stream describes them. A
 * permission request is matched to its call by exact id only, and a record
 * is used once. The table holds nothing across turns: `clear` empties it.
 */
export interface ToolCallTable {
   /**
    * Notes a `tool_call` (`announced`) or a `tool_call_update` from the
    * stream. Returns the call, once, when it has run without a request.
    */
   note(update: ToolCallUpdate, announced: boolean): UnrequestedCall | undefined;
   /**
    * Builds the report for a permission request and marks its call as asked. `meta` is the request's
    * own top-level `_meta`, which the policy's mappings may read.
    */
   report(request: ToolCallUpdate, meta?: unknown): ToolCallReport;
   clear(): void;
   /** Entries held, of every kind. */
   readonly size: number;
}

const present = <T>(value: T | null | undefined): value is T => undefined !== value && null !== value;

/** An id the service can use: a non-empty string. */
const usable = (id: unknown): id is string => 'string' === typeof id && '' !== id;

/** What each ACP status is called in an update. Any other status is left out. */
const STATUS = new Map<string, ToolCallStatus>([
   ['pending', 'pending'], ['in_progress', 'running'], ['completed', 'completed'], ['failed', 'failed'],
]);

/** A path the service can show: a string with a character other than white space. */
const shown = (path: unknown): path is string => 'string' === typeof path && '' !== path.trim();

/**
 * An entry that says nothing: not an object at all, or a diff with no path to show. Dropping it keeps
 * the empty block that Kiro's V3 server sends before an ask from replacing real content.
 */
function isBlank(entry: unknown): boolean {
   if (null === entry || 'object' !== typeof entry) { return true; }
   const { type, path } = entry as { type?: unknown; path?: unknown };
   return 'diff' === type && !shown(path);
}

/** The record after `update`: a field the update names replaces the earlier one. */
function merge(previous: CallRecord | undefined, update: ToolCallUpdate): CallRecord {
   const next: CallRecord = { ...previous, ran: previous?.ran ?? false };
   if (present(update.kind))      { next.kind      = update.kind; }
   if (present(update.title))     { next.title     = update.title; }
   if (present(update.content))
   {
      // Blank entries are dropped. If that leaves nothing of a non-empty list, earlier content stays.
      const kept = update.content.filter(entry => !isBlank(entry));
      if (0 < kept.length || 0 === update.content.length) { next.content = kept; }
   }
   if (present(update.locations)) { next.locations = update.locations; }
   if (undefined !== update.rawInput) { next.rawInput = update.rawInput; }
   if ('in_progress' === update.status || 'completed' === update.status) { next.ran = true; }
   return next;
}

function kindOf(kind: string | undefined): ToolCallKind {
   return undefined !== kind && KINDS.has(kind) ? kind as ToolCallKind : 'other';
}

/**
 * The command, exactly as received: `command` must be a non-blank string. `commands` only checks it.
 * When present it must be an array, empty allowed, of non-blank strings that each occur in `command`
 * as an exact substring. Any other shape leaves the command missing, so governance denies.
 */
function commandOf(rawInput: unknown): string | undefined {
   if (null === rawInput || 'object' !== typeof rawInput) { return undefined; }
   const { command, commands } = rawInput as { command?: unknown; commands?: unknown };
   if ('string' !== typeof command || '' === command.trim()) { return undefined; }
   if (undefined === commands) { return command; }
   const agrees = (entry: unknown) =>
      'string' === typeof entry && '' !== entry.trim() && command.includes(entry);
   return Array.isArray(commands) && commands.every(agrees) ? command : undefined;
}

/** Paths from the locations, then from the diff blocks; each once, as given. */
function pathsOf(record: CallRecord): string[] {
   const found = [
      ...(record.locations ?? []).map(location => location.path),
      ...(record.content ?? []).flatMap(block => 'diff' === block.type ? [block.path] : []),
   ];
   return [...new Set(found)].filter(path => '' !== path.trim());
}

function diffOf(record: CallRecord): string | undefined {
   const blocks = (record.content ?? []).flatMap(block => 'diff' === block.type ? [block] : []);
   if (0 === blocks.length) { return undefined; }
   return blocks
      .map(block => `--- ${block.path}\n${block.oldText ?? ''}\n+++ ${block.path}\n${block.newText}`)
      .join('\n');
}

/** The block an entry gives, or nothing when it cannot be shown: no path, or a text that is no string. */
function usableBlock(entry: unknown): DiffBlock | undefined {
   if (null === entry || 'object' !== typeof entry) { return undefined; }
   const { path, oldText, newText } = entry as { path?: unknown; oldText?: unknown; newText?: unknown };
   if (!shown(path) || 'string' !== typeof newText) { return undefined; }
   if (undefined !== oldText && null !== oldText && 'string' !== typeof oldText) { return undefined; }
   return { path, oldText: 'string' === typeof oldText ? oldText : null, newText };
}

/** The usable blocks among `entries`, reduced to path, old text and new text, in order. */
const usableBlocks = (entries: readonly unknown[]): DiffBlock[] =>
   entries.flatMap(entry => { const block = usableBlock(entry); return undefined === block ? [] : [block]; });

/**
 * What the policy's mapping makes of a record's raw input, checked. A mapping that throws, or returns
 * anything but a list, gives none. The throw is swallowed so that no text of it can leak.
 */
function mappedBlocks(map: AcpPolicy['diffBlocksOf'], record: CallRecord, meta: unknown): DiffBlock[] {
   if (undefined === map) { return []; }
   try {
      const mapped: unknown = map(record.rawInput, meta);
      return Array.isArray(mapped) ? usableBlocks(mapped) : [];
   }
   catch { return []; }
}

const isWrite = (value: unknown): value is NonNullable<ToolCallReport['write']> =>
   'replace' === value || 'whole' === value || 'append' === value;

/**
 * What the policy's write method says about a record, checked: the write only when it is exactly one of the
 * three, and the join only for an append whose join has two strings. Anything else, or a throw, gives
 * nothing. The throw is swallowed so that no text of it can leak.
 */
function writeFields(
   writeOf: AcpPolicy['writeOf'], record: CallRecord, meta: unknown,
): Pick<ToolCallReport, 'write' | 'appendJoin'> {
   if (undefined === writeOf) { return {}; }
   try {
      const said: unknown = writeOf(record.rawInput, meta);
      if (null === said || 'object' !== typeof said) { return {}; }
      const { write, appendJoin } = said as { write?: unknown; appendJoin?: unknown };
      if (!isWrite(write)) { return {}; }
      if ('append' !== write) { return { write }; }
      const { afterNewline, otherwise } = (appendJoin ?? {}) as { afterNewline?: unknown; otherwise?: unknown };
      return 'string' === typeof afterNewline && 'string' === typeof otherwise
         ? { write, appendJoin: { afterNewline, otherwise } }
         : { write };
   }
   catch { return {}; }
}

/** The report for a record. The title is never used as the command. */
function buildReport(
   record: CallRecord, map: AcpPolicy['diffBlocksOf'], writeOf: AcpPolicy['writeOf'], meta: unknown,
): ToolCallReport {
   const report: ToolCallReport = { kind: kindOf(record.kind), title: record.title ?? '' };
   const command = commandOf(record.rawInput);
   const paths   = pathsOf(record);
   const diff    = diffOf(record);
   const { write, appendJoin } = writeFields(writeOf, record, meta);
   // The agent's own blocks win; the mapping is asked only when it sent none. An append never uses them:
   // whether one holds the whole file or the added text is not known.
   const own     = usableBlocks((record.content ?? []).filter(entry => 'diff' === entry.type));
   const blocks  = 0 < own.length && 'append' !== write ? own : mappedBlocks(map, record, meta);
   if (undefined !== command)         { report.command  = command; }
   if (0 < paths.length)              { report.paths    = paths; }
   if (undefined !== diff)            { report.diff     = diff; }
   if (undefined !== record.rawInput) { report.rawInput = record.rawInput; }
   if (0 < blocks.length) { report.diffBlocks = blocks; }
   if (undefined !== write)      { report.write      = write; }
   if (undefined !== appendJoin) { report.appendJoin = appendJoin; }
   return report;
}

/**
 * The update for one `tool_call` or `tool_call_update` message: only what that message carried,
 * read the way governance reads it. Nothing from the diff, the rest of the raw input or the
 * content is passed on. A message with no usable id gives no update.
 */
export function turnUpdateOf(message: ToolCallUpdate): TurnUpdate | undefined {
   if (!usable(message.toolCallId)) { return undefined; }
   const record  = merge(undefined, message);
   const update: Extract<TurnUpdate, { type: 'tool_call' }> = { type: 'tool_call', id: message.toolCallId };
   const status  = STATUS.get(message.status ?? '');
   const command = commandOf(record.rawInput);
   const paths   = pathsOf(record);
   if (present(message.kind))             { update.kind    = kindOf(message.kind); }
   if ('string' === typeof message.title) { update.title   = message.title; }
   if (undefined !== status)              { update.status  = status; }
   if (undefined !== command)             { update.command = command; }
   if (0 < paths.length)                  { update.paths   = paths; }
   return update;
}

export function createToolCallTable(
   diffBlocksOf?: AcpPolicy['diffBlocksOf'], writeOf?: AcpPolicy['writeOf'],
): ToolCallTable {
   const calls    = new Map<string, CallRecord>();
   const asked    = new Set<string>();
   const reported = new Set<string>();

   return {
      note(update, announced) {
         const id = update.toolCallId;
         // A new announcement starts the call afresh; updates for a call that was asked are ignored.
         if (announced) { asked.delete(id); }
         else if (asked.has(id)) { return undefined; }
         const record = merge(announced ? undefined : calls.get(id), update);
         calls.set(id, record);
         const kind = kindOf(record.kind);
         if (!record.ran || reported.has(id) || UNGATED.has(kind)) { return undefined; }
         reported.add(id);
         return { toolCallId: id, kind, paths: pathsOf(record) };
      },

      report(request, meta) {
         const id     = request.toolCallId;
         const record = merge(calls.get(id), request);
         calls.delete(id);
         asked.add(id);
         return { ...(usable(id) ? { id } : {}), ...buildReport(record, diffBlocksOf, writeOf, meta) };
      },

      clear() {
         calls.clear();
         asked.clear();
         reported.clear();
      },

      get size() { return calls.size + asked.size + reported.size; },
   };
}

/** The answer that selects nothing: the request is cancelled. */
export function cancelledAnswer(): RequestPermissionResponse {
   return { outcome: { outcome: 'cancelled' } };
}

const selected = (option: PermissionOption): RequestPermissionResponse =>
   ({ outcome: { outcome: 'selected', optionId: option.optionId } });

/**
 * Answers a permission request with one of its own options, chosen by kind
 * only: `allow_once` for an approve, `reject_once` for a deny. An approve with
 * no `allow_once` offered falls back to `reject_once`; with neither, or a deny
 * with no `reject_once`, the request is cancelled. `onMissing` hears which
 * decision could not be honoured. An `allow_always` or `reject_always` option
 * is never selected.
 */
export function answerFor(
   options:   readonly PermissionOption[],
   decision:  ToolCallDecision,
   onMissing: (wanted: ToolCallDecision) => void,
): RequestPermissionResponse {
   const allow  = options.find(option => 'allow_once' === option.kind);
   const reject = options.find(option => 'reject_once' === option.kind);
   if ('approve' === decision) {
      if (undefined !== allow) { return selected(allow); }
      onMissing(decision);
      return undefined !== reject ? selected(reject) : cancelledAnswer();
   }
   if (undefined !== reject) { return selected(reject); }
   onMissing(decision);
   return cancelledAnswer();
}
