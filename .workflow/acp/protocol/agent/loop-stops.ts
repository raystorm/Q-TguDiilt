/**
 * Why the automated changeover process stops, what a prompt and its loop share, and the chat
 * lines the loop shows. No I/O.
 */
import type { BlockStopReason } from '../completion-block.js';
import { HANDOFF_PATH, MESSAGE_PATH } from '../workflow-command.js';

/**
 * Why the automated changeover process stopped.
 *
 * From the completion block of the turn's text (`BlockStopReason`):
 * - `no_suggestion`: the text suggests no next step. The ordinary end of a prompt.
 * - `several_suggestions`: the text suggests more than one next step.
 * - `no_target`: the suggested step names no profile.
 * - `unknown_profile`: the profile named, in the text or in the handoff file, is not a known one.
 *
 * From the checks the loop runs:
 * - `call_refused`: a tool call of the handoff turn or the send turn was not approved. It is checked first.
 * - `handoff_not_written`: the handoff file was not written in the turn, or it names another profile.
 * - `message_not_written`: the message file was not written in the turn, or it names another profile.
 * - `handoff_in_trip`: a handoff came inside a side trip, which moves only by a send.
 * - `status_not_confirmed`: the status file did not say what the next command, or the end of a side
 *   trip, needs.
 * - `handoff_not_complete`: after a handoff, the sender's status file did not confirm the start.
 * - `send_not_complete`: after a send, the sender's status file did not confirm the receive.
 * - `no_profile`: a handoff or a send was made in a chat with no profile, so there is no status file
 *   to read.
 *
 * From how a turn ends:
 * - `abnormal_end`: the turn ended on a limit or a refusal.
 * - `failed`: a turn or a delivery failed. Also the value until a stop says otherwise.
 * - `cancelled`: the user cancelled, or the connection closed.
 */
export type LoopStop =
   | BlockStopReason | 'call_refused' | 'handoff_not_written' | 'message_not_written' | 'handoff_in_trip'
   | 'status_not_confirmed' | 'handoff_not_complete' | 'send_not_complete' | 'no_profile' | 'abnormal_end'
   | 'failed' | 'cancelled';

/**
 * The stops after which the loop logs what the agent said in the turn it checked (`changeover_reply`):
 * the ones where the agent claimed a changeover step that the files do not show.
 */
export const REPLY_STOPS: ReadonlySet<LoopStop> = new Set<LoopStop>([
   'handoff_not_written', 'handoff_not_complete', 'message_not_written', 'send_not_complete',
   'status_not_confirmed',
]);

/** How many characters of that text the log keeps, after the text is redacted. */
export const EXCERPT_CHARS = 300;

/**
 * What a prompt and its loop share: whether the service sent a command, whether a send failed,
 * how many profile changes the loop made, and why it stopped (`failed` until it says otherwise).
 */
export interface LoopState {
   moved: boolean; deliveryFailed: boolean; profileHop: number; stop: LoopStop; word?: string;
}

/** A chat line of its own: it never joins the text before or after it. */
export const paragraph = (text: string) => `\n\n${text}\n\n`;

/** The line that announces a command the service sends. */
export const changeoverLine = (command: string) => paragraph(`Changeover: sending \`${command}\``);

const ENTER_COMMAND = 'Enter the command you want, for example `@handoff to=<Profile>`.';

/**
 * What a stop line names: the sending profile, the target of the handoff, the check's outcome word, and,
 * for a call that was not approved, the first such call, how many others there were, and which turn it was.
 * `command` is the suggested command a stop names.
 */
export interface StopDetail {
   from?: string; target?: string; outcome?: string; command?: string;
   refused?: { title: string; outcome: string; more: number }; turn?: 'handoff' | 'send';
}

/**
 * The chat line that says why the loop stopped, or undefined when the stop has none. The word
 * (an unknown profile) is shown as the agent wrote it, capped at 64 characters. A failure or an
 * abnormal end shows a line only when the service sent a command in this prompt: an ordinary
 * prompt keeps its own end line. A handoff or a send that does not start shows what was not sent, why,
 * and the command to type; `detail` carries the profile names and the outcome, never text read from a
 * file, and an unknown target is written `<Profile>`. A send in a chat with no profile has a line of its
 * own. A suggested command, and the end of a side trip, that the status file does not confirm show the
 * same three parts.
 */
export function stopLine(
   reason: LoopStop, word: string | undefined, moved: boolean, detail: StopDetail = {},
): string | undefined
{
   const target = detail.target ?? '<Profile>';
   const retry  = `Run \`@handoff to=${target}\` again.`;
   switch (reason) {
      case 'several_suggestions':
         return 'Several next steps are suggested above. Enter the one you want, '
            + 'for example `@handoff to=<Profile>`.';
      case 'no_target':
         return `The agent's next step names no profile to hand off to. ${ENTER_COMMAND}`;
      case 'unknown_profile': {
         const shown = (word ?? '').slice(0, 64).replace(/\r\n|\r|\n/g, ' ');
         return `"${shown}" is not a known profile. ${ENTER_COMMAND}`;
      }
      case 'call_refused': {
         const call   = detail.refused ?? { title: 'a call', outcome: 'unknown', more: 0 };
         const others = 0 === call.more ? '' : ` and ${call.more} more`;
         const what   = `\`${call.title}\` (\`${call.outcome}\`)${others}`;
         return 'send' === detail.turn
            ? `\`@receive\` was not sent: a call in the send turn was not approved: ${what}. `
               + `Run \`@send to=${target}\` again.`
            : `\`@start\` was not sent: a call in the handoff turn was not approved: ${what}. ${retry}`;
      }
      case 'handoff_not_written':
         return '`@start` was not sent: the handoff file was not written for this turn, or it names a '
            + `different profile (${HANDOFF_PATH}). ${retry}`;
      case 'handoff_not_complete':
         return `\`@start\` was not sent: the ${detail.from ?? '<Profile>'} status file does not say `
            + `\`complete\` for ${target} (${detail.outcome ?? 'unknown'}). ${retry}`;
      case 'no_profile':
         return 'send' === detail.turn
            ? '`@receive` was not sent: this chat has no profile, so no status file can be checked. '
               + `Enter \`@as <Profile>\`, then run \`@send to=${target}\` again.`
            : '`@start` was not sent: this chat has no profile, so no status file can be checked. '
               + `Enter \`@as <Profile>\`, then run \`@handoff to=${target}\` again.`;
      case 'send_not_complete':
         return `\`@receive\` was not sent: the ${detail.from ?? '<Profile>'} status file does not say `
            + `\`sent\` for ${target} (${detail.outcome ?? 'unknown'}). Run \`@send to=${target}\` again.`;
      case 'message_not_written':
         return '`@receive` was not sent: the message file was not written for this turn, or it names a '
            + `different profile (${MESSAGE_PATH}). Run \`@send to=${target}\` again.`;
      case 'status_not_confirmed': {
         const sender  = detail.from ?? '<Profile>';
         const outcome = detail.outcome ?? 'unknown';
         if (undefined === detail.command) {
            return `The side trip did not end: the ${sender} status file does not say \`complete\` `
               + `(${outcome}). Ask ${sender} to finish.`;
         }
         return `\`${detail.command}\` was not sent: the ${sender} status file does not say \`ready\` `
            + `for it (${outcome}). Type \`${detail.command}\` to go on.`;
      }
      case 'handoff_in_trip':
         return 'A side trip moves only by a send. Enter the command you want, '
            + 'for example `@send to=<Profile>`.';
      case 'abnormal_end':
      case 'failed':
         return moved ? 'Automatic changeover stopped.' : undefined;
      default:
         return undefined;
   }
}
