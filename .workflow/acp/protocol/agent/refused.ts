/**
 * A tool call that was not approved, kept for the gate of the changeover: the title the service makes of
 * the call, and how the call ended. Nothing here reads the agent's own title. A call the user rejected
 * with "Reject and ask why" is marked: it does not stop the step by itself.
 */
import type { ToolCallReport } from '../../drivers/governed-driver.js';

/** How a call ended without approval. `turn_ended` is a call reported after its turn had returned. */
export type RefusedOutcome = 'denied' | 'rejected' | 'cancelled' | 'errored' | 'turn_ended';

/** One call that was not approved: its title and how it ended; `explain` when the user asked why. */
export interface Refused { title: string; outcome: RefusedOutcome; explain?: true }

const TITLE_MAX = 120;

/**
 * One line that names a call without trusting the agent: its kind, then the first path or the command.
 * Backticks go and line breaks become a space, so the title is safe inside a code span of one chat line.
 * The cut comes after the cleaning. Never throws, whatever the report holds.
 */
export function titleOf(report: ToolCallReport): string {
   const kind    = 'string' === typeof report?.kind ? report.kind : 'other';
   const path    = Array.isArray(report?.paths)
      ? report.paths.find((each): each is string => 'string' === typeof each && '' !== each)
      : undefined;
   const command = 'string' === typeof report?.command && '' !== report.command ? report.command : undefined;
   const subject = path ?? command;
   const title   = undefined === subject ? kind : `${kind} ${subject}`;
   return title.replace(/`/g, '').replace(/\r\n|\r|\n/g, ' ').slice(0, TITLE_MAX);
}
