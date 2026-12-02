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
 * - `handoff_not_written`: the handoff file was not written in the turn, or it names another profile.
 * - `message_not_written`: the message file was not written in the turn, or it names another profile.
 * - `handoff_in_trip`: a handoff came inside a side trip, which moves only by a send.
 * - `status_not_confirmed`: the status file did not say what the next command, or the end of a side
 *   trip, needs.
 * - `handoff_not_complete`: after a handoff, the sender's status file did not confirm the start.
 * - `no_profile`: a handoff was made in a chat with no profile, so there is no status file to read.
 *
 * From how a turn ends:
 * - `abnormal_end`: the turn ended on a limit or a refusal.
 * - `failed`: a turn or a delivery failed. Also the value until a stop says otherwise.
 * - `cancelled`: the user cancelled, or the connection closed.
 */
export type LoopStop =
   | BlockStopReason | 'handoff_not_written' | 'message_not_written' | 'handoff_in_trip'
   | 'status_not_confirmed' | 'handoff_not_complete' | 'no_profile' | 'abnormal_end' | 'failed' | 'cancelled';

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

/** What a stop line names: the sending profile, the target of the handoff and the check's outcome word. */
export interface StopDetail { from?: string; target?: string; outcome?: string }

/**
 * The chat line that says why the loop stopped, or undefined when the stop has none. The word
 * (an unknown profile) is shown as the agent wrote it, capped at 64 characters. A failure or an
 * abnormal end shows a line only when the service sent a command in this prompt: an ordinary
 * prompt keeps its own end line. A handoff that does not start shows what was not sent, why, and the
 * command to type; `detail` carries the profile names and the outcome, never text read from a file,
 * and an unknown target is written `<Profile>`.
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
      case 'handoff_not_written':
         return '`@start` was not sent: the handoff file was not written for this turn, or it names a '
            + `different profile (${HANDOFF_PATH}). ${retry}`;
      case 'handoff_not_complete':
         return `\`@start\` was not sent: the ${detail.from ?? '<Profile>'} status file does not say `
            + `\`complete\` for ${target} (${detail.outcome ?? 'unknown'}). ${retry}`;
      case 'no_profile':
         return '`@start` was not sent: this chat has no profile, so no status file can be checked. '
            + `Enter \`@as <Profile>\`, then run \`@handoff to=${target}\` again.`;
      case 'message_not_written':
         return 'The message file was not written for this turn, or it names a different profile '
            + `(${MESSAGE_PATH}).`;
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
