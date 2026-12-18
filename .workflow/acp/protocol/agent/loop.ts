/**
 * The automated changeover process: after every turn that ended normally, the step the workflow
 * calls for, until a stop.
 */
import { Driver } from '../../drivers/governed-driver.js';
import { join } from 'node:path';
import { Logger } from '../../shared/logger.js';
import { redact } from '../../shared/redact.js';
import type { StopReason } from '@agentclientprotocol/sdk';
import { UpdateSink } from '../update-sink.js';
import { parseCompletionBlock } from '../completion-block.js';
import { checkHandoff } from '../handoff-check.js';
import { StatusCheck, StatusCommand, StatusOutcome, checkStatus } from '../status-check.js';
import {
   EXCERPT_CHARS, LoopState, LoopStop, REPLY_STOPS, StopDetail, changeoverLine, paragraph, stopLine,
} from './loop-stops.js';
import {
   HANDOFF_PATH, MESSAGE_PATH, ProfileNames, STATUS_DIR, detectHandoff, detectSend,
} from '../workflow-command.js';
import { SessionRecord } from '../session-store.js';
import type { ClientContext } from './index.js';
import type { Activation } from './activation.js';
import { MAX_FOLLOW_UPS, followUpPrompt } from './follow-up.js';
import { SideTrip, backLine, returnPrompt, sideTripLine } from './side-trip.js';
import { textUpdate } from './turn.js';
import type { TurnRunner } from './turn.js';
import type { Refused } from './refused.js';

/** What the boundary needs to run the automated changeover process of a prompt. */
export function createLoop(
   { logger, profileNames, workDir, runTurn, applyActivation, governedDriver, sideTrip }: {
      logger: Logger; profileNames: ProfileNames; workDir: string; runTurn: TurnRunner;
      applyActivation: Activation['applyActivation']; governedDriver: Activation['governedDriver'];
      sideTrip: SideTrip;
   },
) {
   /**
    * The automated changeover process. Runs the user's command, then, after every turn that ended
    * normally, the step the workflow calls for. The last command was a handoff, typed or sent: no call
    * of its turn may have been refused, the handoff file is checked, the sending profile's status file
    * must say it completed the handoff, and `@start` runs in a fresh session. The last command was a
    * send, typed or sent: no call of its turn may have been refused, the message file is checked, the
    * chat must have a profile, its status file must say it sent the message, and `@receive` runs in a
    * fresh session; from the
    * main thread the running session is parked, which opens a side trip, and inside the trip the
    * sender's session is released. Otherwise the completion block of the turn's text names the next
    * step: when the profile's status file confirms it, `@handoff to=<profile>` or `@send
    * to=<profile>` runs in the same session, or the loop stops. A side trip moves only by a send.
    * A turn in it that suggests nothing ends it when the profile's status file says it is complete:
    * the running session is released, the parked one is restored and sent the return prompt. A
    * prompt that holds both a handoff and a send stops. A cancel, an abnormal end or a failed
    * delivery stops the loop too. After a turn in which the user rejected a call with "Reject and ask
    * why", and before any step is decided, one follow-up prompt goes to the same session. The step waits
    * and is decided from the follow-up turn's own result, and the calls the user asked to explain never
    * stop it. At most `MAX_FOLLOW_UPS` go in a row, then the request does not offer the button; a
    * cancel, an abnormal end or a failed delivery sends none. A stop where the agent claimed a step the
    * files do not show logs the
    * first 300 characters of that turn's text, redacted. A suggested command, or the end of a side trip,
    * that the status file does not confirm shows one line that says why. The signal is read after
    * every wait. The trip is open while the
    * record's parked slot is set; the loop keeps no other state. Returns the ACP stop reason of the
    * last turn that ran, or `cancelled`.
    */
   async function runLoop(loop: {
      sessionId: string; record: SessionRecord; driver: Driver; command: string; startedAt: number;
      signal: AbortSignal; sink: UpdateSink; cx: ClientContext; state: LoopState;
   }): Promise<{ stopReason: StopReason }> {
      const { sessionId, record, signal, sink, cx, state } = loop;
      let { driver, command, startedAt } = loop;
      // Whether the last command was a handoff or a send, typed or sent, and the profile the service
      // sent it to. A prompt that holds both words is neither: it stops after its turn.
      const both = detectHandoff(command) && detectSend(command);
      let after: 'handoff' | 'send' | undefined = detectHandoff(command) ? 'handoff'
         : detectSend(command) ? 'send' : undefined;
      let sentTo: string | undefined;
      // The command about to go out, for the log; `counts` when it is a new profile change, `label`
      // the chat line that follows it.
      let sent: {
         trigger: 'handoff' | 'start' | 'send' | 'receive' | 'return'; from?: string; to?: string;
         counts: boolean; label?: string;
      };

      // What the agent said in the last turn that ran, for the diagnostic of a stop.
      let said = '';

      // The follow-ups sent in this run, and the refused calls of its turns, kept by reference so a call
      // reported late still joins. A run ends at the first turn with no call the user asked to explain.
      let followUps = 0;
      const earlier: Refused[][] = [];

      /**
       * Ends the loop. For the stops of `REPLY_STOPS` it first logs what the agent said in the turn it
       * checked (redacted whole, then cut), then shows the line for `reason`, if it has one.
       */
      const stop = async (
         reason: LoopStop, stopReason: StopReason, word?: string, detail?: StopDetail,
      ) => {
         state.stop = reason;
         state.word = word;
         if (REPLY_STOPS.has(reason)) {
            logger.info('changeover_reply', {
               sessionId, reason, excerpt: redact(said).slice(0, EXCERPT_CHARS),
            });
         }
         const line = stopLine(reason, word, state.moved, detail);
         if (undefined !== line) { await sink.send(textUpdate(paragraph(line))); }
         return { stopReason };
      };

      /** Stops for the first call of the turn that was not approved, and says how many others there were. */
      const refusedStop = (kind: 'handoff' | 'send', refused: Refused[]) => stop(
         'call_refused', 'end_turn', undefined,
         { turn: kind, target: sentTo, refused: { ...refused[0], more: refused.length - 1 } },
      );

      /**
       * Reads the status file of the running profile for `check`, logs the outcome and returns it. The
       * prose only triggers the read; the file decides. A session with no profile has no file to match.
       * `expected` is the profile the file must name; the end check names none.
       */
      const readStatus = (check: StatusCommand, expected = ''): StatusOutcome => {
         const status: StatusCheck = undefined === record.profile
            ? { outcome: 'missing' }
            : checkStatus({
               dir: join(workDir, STATUS_DIR), profile: record.profile, startedAt, names: profileNames,
               command: check, expected,
            });
         if (undefined !== status.failureCode) {
            logger.warn('status_read_failed', { sessionId, code: status.failureCode });
         }
         logger.info('status_check', {
            sessionId, ...(undefined === record.profile ? {} : { profile: record.profile }),
            check, outcome: status.outcome,
         });
         return status.outcome;
      };

      for (;;) {
         const turn = await runTurn({
            sessionId, record, driver, command, signal, sink, cx, offerExplain: MAX_FOLLOW_UPS > followUps,
         });
         said = turn.text;
         if ('cancelled' === turn.stopReason) { return stop('cancelled', 'cancelled'); }
         if ('end_turn' !== turn.stopReason) { return stop('abnormal_end', turn.stopReason); }
         await sink.flush();
         if (signal.aborted) { return stop('cancelled', 'cancelled'); }
         if (state.deliveryFailed) { return stop('failed', 'end_turn'); }

         // Ask the agent why, before anything else is decided. Nothing else changes: the step, its start
         // time and the profile changes stay as they are.
         const explained = turn.refused.filter(call => true === call.explain);
         if (0 < explained.length) {
            followUps += 1;
            earlier.push(turn.refused);
            command = followUpPrompt(explained.map(call => call.title));
            if (!await sink.send(textUpdate(paragraph(command)))) { return stop('failed', 'end_turn'); }
            if (signal.aborted) { return stop('cancelled', 'cancelled'); }
            continue;
         }
         // The run is over. Its refused calls are read now, so a call reported late is in them, and the
         // calls the user asked to explain are not.
         const refused = [...earlier.flat(), ...turn.refused].filter(call => true !== call.explain);
         earlier.length = 0;
         followUps      = 0;

         if (both) { return stop('several_suggestions', 'end_turn'); }
         // A side trip is open while the main thread's session is parked.
         const trip = undefined !== record.parked;
         if (trip && 'handoff' === after) { return stop('handoff_in_trip', 'end_turn'); }

         if ('handoff' === after) {
            if (0 < refused.length) { return refusedStop('handoff', refused); }
            const file    = join(workDir, HANDOFF_PATH);
            const checked = checkHandoff({ file, startedAt, names: profileNames, expected: sentTo });
            if (!checked.ok) {
               return undefined === checked.word
                  ? stop('handoff_not_written', 'end_turn', undefined, { target: sentTo })
                  : stop('unknown_profile', 'end_turn', checked.word);
            }
            // Before firing @start, the sending profile's status file must say `complete` for this
            // handoff: the profile's word that every step is done. A chat with no profile has no file.
            const from = record.profile;
            if (undefined === from) {
               return stop('no_profile', 'end_turn', undefined, { target: checked.target });
            }
            const outcome = readStatus('start', checked.target);
            if ('confirmed' !== outcome) {
               return stop(
                  'handoff_not_complete', 'end_turn', undefined, { from, target: checked.target, outcome },
               );
            }
            if (!await applyActivation(record, '@start', { fresh: true })) {
               return stop('handoff_not_written', 'end_turn', undefined, { target: checked.target });
            }
            if (signal.aborted) { return stop('cancelled', 'cancelled'); }
            driver  = governedDriver(sessionId, record);
            // A start after a handoff the user typed is that handoff's profile change.
            sent    = { trigger: 'start', from, to: record.profile, counts: undefined === sentTo };
            command = '@start';
            after   = undefined;
            sentTo  = undefined;
         }
         else if ('send' === after) {
            if (0 < refused.length) { return refusedStop('send', refused); }
            const file    = join(workDir, MESSAGE_PATH);
            const checked = checkHandoff({ file, startedAt, names: profileNames, expected: sentTo });
            if (!checked.ok) {
               return undefined === checked.word
                  ? stop('message_not_written', 'end_turn', undefined, { target: sentTo })
                  : stop('unknown_profile', 'end_turn', checked.word);
            }
            // Before firing @receive, the sending profile's status file must say `sent` for this
            // message: the profile's word that every step is done. A chat with no profile has no file.
            const from = record.profile;
            if (undefined === from) {
               return stop('no_profile', 'end_turn', undefined, { target: checked.target, turn: 'send' });
            }
            const outcome = readStatus('receive', checked.target);
            if ('confirmed' !== outcome) {
               return stop(
                  'send_not_complete', 'end_turn', undefined, { from, target: checked.target, outcome },
               );
            }
            // From the main thread the running session is parked; inside the trip it is released.
            const options = trip ? { fresh: true } : { fresh: true, park: true };
            if (!await applyActivation(record, '@receive', options)) {
               return stop('message_not_written', 'end_turn', undefined, { target: sentTo });
            }
            if (signal.aborted) { return stop('cancelled', 'cancelled'); }
            driver  = governedDriver(sessionId, record);
            // A receive after a send the user typed is that send's profile change.
            sent    = {
               trigger: 'receive', from, to: record.profile, counts: undefined === sentTo,
               label:   undefined === record.profile ? undefined : sideTripLine(record.profile),
            };
            command = '@receive';
            after   = undefined;
            sentTo  = undefined;
         }
         else {
            const block = parseCompletionBlock(turn.text, profileNames);
            // In a side trip a turn with no suggestion is the end; every other stop is a stop as ever.
            const ends = trip && 'stop' === block.kind && 'no_suggestion' === block.reason;
            if ('stop' === block.kind && !ends) { return stop(block.reason, 'end_turn', block.word); }
            if ('continue' === block.kind && trip) { return stop('handoff_in_trip', 'end_turn'); }

            if ('stop' === block.kind) {
               const last    = record.profile;
               const outcome = readStatus('end');
               if ('confirmed' !== outcome || undefined === last) {
                  return stop('status_not_confirmed', 'end_turn', undefined, { from: last, outcome });
               }
               await sideTrip.end(record);
               driver  = governedDriver(sessionId, record);
               sent    = {
                  trigger: 'return', from: last, to: record.profile, counts: true,
                  label:   undefined === record.profile ? undefined : backLine(record.profile),
               };
               command = returnPrompt(last);
            }
            else if ('send' === block.kind) {
               const suggested = `@send to=${block.target}`;
               const outcome   = readStatus('send', block.target);
               if ('confirmed' !== outcome) {
                  return stop(
                     'status_not_confirmed', 'end_turn', undefined,
                     { from: record.profile, outcome, command: suggested },
                  );
               }
               sent    = { trigger: 'send', from: record.profile, to: block.target, counts: true };
               command = suggested;
               after   = 'send';
               sentTo  = block.target;
            }
            else {
               const suggested = `@handoff to=${block.target}`;
               const outcome   = readStatus('handoff', block.target);
               if ('confirmed' !== outcome) {
                  return stop(
                     'status_not_confirmed', 'end_turn', undefined,
                     { from: record.profile, outcome, command: suggested },
                  );
               }
               sent    = { trigger: 'handoff', from: record.profile, to: block.target, counts: true };
               command = suggested;
               after   = 'handoff';
               sentTo  = block.target;
            }
         }
         if (!await sink.send(textUpdate(changeoverLine(command)))) { return stop('failed', 'end_turn'); }
         if (undefined !== sent.label && !await sink.send(textUpdate(paragraph(sent.label)))) {
            return stop('failed', 'end_turn');
         }
         if (signal.aborted) { return stop('cancelled', 'cancelled'); }
         state.moved = true;
         if (sent.counts) { state.profileHop += 1; }
         logger.info('changeover_sent', {
            sessionId, ...(undefined === sent.from ? {} : { from: sent.from }),
            to: sent.to, trigger: sent.trigger, profileHop: state.profileHop,
         });
         startedAt = Date.now();
      }
   }

   return runLoop;
}
