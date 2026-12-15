/**
 * The tool calls of a turn. Governance decides each call a driver reports: approve and deny map
 * straight through, and an ask goes to the user as a detail update followed by a permission
 * request. Both name the call with a title the service makes, never one the agent wrote. An ask
 * also says why it asks: one fixed sentence for each cause governance names, in the chat line and
 * as the first block of the content of the detail and the request. An ask for an edit also
 * carries the diff against the file as it is now, in the detail, the request and the chat line;
 * the service reads the file for that, only for an ask, and only to display it. When the old text
 * cannot be shown, a sentence says why instead. Anything that goes wrong denies. The service never
 * answers an ask itself. The request of a call in a turn also offers "Reject and ask why", which
 * denies the call like a Reject and marks it, so that the loop can send the follow-up.
 */
import { lstat as fsLstat } from 'node:fs/promises';
import { DiffBlock, ToolCallDecision, ToolCallReport } from '../../drivers/governed-driver.js';
import { GovernanceEngine, askDetails } from '../../governance/engine.js';
import { Decision } from '../../governance/types.js';
import { Logger } from '../../shared/logger.js';
import { AskDetails } from '../../shared/types.js';
import type { RequestPermissionResponse } from '@agentclientprotocol/sdk';
import { AskCard, AskShown, Cards, Outcome, ownCard } from '../cards.js';
import type { UpdateSink, UpdateSlot } from '../update-sink.js';
import { askContent, sendableBlocks } from './ask-diff.js';
import { askGroup } from './ask-reason.js';
import { Lstat, approvalLine, askTitle, onceLookup, usablePaths } from './ask-title.js';
import type { ClientContext } from './index.js';
import { type ReadFile, onceRead, readFileBytes } from './read-file.js';
import { Refused, RefusedOutcome, titleOf } from './refused.js';

export const SESSION_UPDATE = 'session/update';
const REQUEST_PERMISSION = 'session/request_permission';

/**
 * How the IDE answered an approval request. `explain` is "Reject and ask why", valid only when the
 * request offered it. `invalid` is anything unrecognized.
 */
export type AskAnswer = 'allow' | 'reject' | 'explain' | 'cancelled' | 'invalid';

/** What governance decided, and the outcome the call's card shows; `explain` when the user asked why. */
interface Decided { decision: ToolCallDecision; outcome: Outcome; explain?: true }

/** The outcomes that mean the call was not approved. */
const isRefused = (outcome: Outcome): outcome is Exclude<RefusedOutcome, 'turn_ended'> =>
   'denied' === outcome || 'rejected' === outcome || 'cancelled' === outcome || 'errored' === outcome;

/** Shown with the details when governance could not evaluate a report. */
const GOVERNANCE_UNAVAILABLE_NOTE = 'governance could not evaluate this action';

/**
 * What the boundary needs to decide the tool calls of its turns. The counter of calls lives here.
 * `lstat` tells an edit of a new file from one of an existing file; the file system's by default.
 * `cwd` is what a relative path is resolved against: the folder the driver starts the agent in,
 * which is the process's, taken when the ask is made. `read` gives the bytes of a file, or of its
 * end, for display only; the file system's by default.
 */
export function createToolCalls(
   { governance, logger, lstat = fsLstat, cwd, read = readFileBytes }:
   { governance: GovernanceEngine; logger: Logger; lstat?: Lstat; cwd?: string; read?: ReadFile },
) {
   let callSeq = 0;

   /**
    * Ask: emit the detail `session/update` (the specifics: command, paths, diff, params, on
    * the call's card), then the chat line that repeats the title and shows the diff, BEFORE the
    * approval request, which names that card and is correlated by ACP session id. Either one not delivered means
    * no request: the user is never asked about what they were not shown. Returns
    * `{ approved, answer }`. Anything
    * but an explicit allow is not approved; an unrecognized answer is
    * reported as `invalid` so the caller can tell it from a user's rejection. The third option,
    * "Reject and ask why", is offered only when `offerExplain` is set; an ask outside a turn never
    * offers it. Denial or cancellation leave the session usable.
    */
   async function askVia(
      target: { sessionId: string },
      card: AskCard,
      cx: ClientContext,
      sendDetail: (update: unknown) => Promise<boolean>,
      issued: () => void,
      offerExplain = false,
   ): Promise<{ approved: boolean; answer: AskAnswer }> {
      const sent = await sendDetail(card.update);
      if (!sent) { throw new Error('the ask detail was not delivered'); }
      if (undefined !== card.line && !await sendDetail(card.line)) {
         throw new Error('the approval line was not delivered');
      }

      const pending = cx.request(REQUEST_PERMISSION, {
         sessionId: target.sessionId,
         ...(undefined !== card.toolCall ? { toolCall: card.toolCall } : {}),
         options: [
            { kind: 'allow_once',  name: 'Allow',  optionId: 'allow'  },
            { kind: 'reject_once', name: 'Reject', optionId: 'reject' },
            ...(offerExplain
               ? [{ kind: 'reject_once', name: 'Reject and ask why', optionId: 'explain' }] : []),
         ],
      });
      issued();
      const response = await pending as RequestPermissionResponse;

      const outcome = response?.outcome;
      if ('selected' === outcome?.outcome) {
         if ('allow'  === outcome.optionId) { return { approved: true,  answer: 'allow'  }; }
         if ('reject' === outcome.optionId) { return { approved: false, answer: 'reject' }; }
         if (offerExplain && 'explain' === outcome.optionId) { return { approved: false, answer: 'explain' }; }
      }
      else if ('cancelled' === outcome?.outcome) { return { approved: false, answer: 'cancelled' }; }
      return { approved: false, answer: 'invalid' };
   }

   /** The ask with its detail sent straight to the client, outside any turn's sink. */
   async function ask(
      target: { sessionId: string },
      specifics: AskDetails,
      cx: ClientContext,
   ): Promise<{ approved: boolean; answer: AskAnswer }> {
      return askVia(target, { update: ownCard(specifics) }, cx, async update => {
         await cx.notify(SESSION_UPDATE, { sessionId: target.sessionId, update });
         return true;
      }, () => undefined);
   }

   /**
    * A call the abort ended: denied and logged, never shown to the user. Anything that ends a
    * call, or an open ask, after the abort is part of the cancel.
    */
   function denyCancelled(
      context: { sessionId: string; callId: number }, answeredBy: string, cause?: string,
   ): Decided {
      const outcome: Record<string, unknown> = {
         ...context, action: 'deny', answeredBy, reason: 'cancelled',
      };
      if (undefined !== cause) { outcome.cause = cause; }
      logger.info('governance_outcome', outcome);
      return { decision: 'deny', outcome: 'cancelled' };
   }

   /**
    * The title of an ask, the diff blocks it sends and the sentences for the blocks it cannot show
    * and for a line break it assumed, or `undefined` when the turn is aborted first. They wait for
    * the file system, so the abort must not wait for them: a lookup or a read that never returns
    * holds nothing, and no read starts once the turn is aborted. One lookup per path serves the
    * title and the blocks, and one read per path and part serves all the blocks.
    */
   async function shownUnlessAborted(
      report: ToolCallReport, signal: AbortSignal,
   ): Promise<
      { title: string; blocks: DiffBlock[]; notShown: string[]; joined: string[] } | undefined
   > {
      let stop!: () => void;
      const aborted = new Promise<undefined>(resolve => { stop = () => resolve(undefined); });
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) { stop(); }
      const files = {
         lstat: onceLookup(lstat),
         read:  onceRead((path, part, limit) =>
            signal.aborted ? Promise.reject(new Error('aborted')) : read(path, part, limit)),
         cwd:   cwd ?? process.cwd(),
      };
      // The title looks its paths up first, then the blocks look up theirs.
      const made = Promise.all([
         askTitle(report, files.lstat, files.cwd), sendableBlocks(report, files),
      ]).then(([title, shown]) => ({ title, ...shown }));
      try { return await Promise.race([made, aborted]); }
      finally { signal.removeEventListener('abort', stop); }
   }

   /**
    * Asks the user about one tool call and logs how it ended. A throw (the
    * detail update or the request failed) or an unrecognized answer denies,
    * logged; the IDE's error text is never logged. "Reject and ask why" is logged as a Reject with
    * `reason: 'explain'`.
    */
   async function askForApproval(
      context: { sessionId: string; callId: number },
      card: AskCard,
      cx: ClientContext,
      signal: AbortSignal,
      slot: UpdateSlot,
      offerExplain: boolean,
   ): Promise<Decided> {
      // After the abort nothing more is shown: the call ends as cancelled.
      const send = (update: unknown) => signal.aborted ? Promise.resolve(false) : slot.send(update);
      let result: { approved: boolean; answer: AskAnswer };
      try {
         result = await askVia(
            { sessionId: context.sessionId }, card, cx, send, () => slot.release(), offerExplain,
         );
      }
      catch {
         if (signal.aborted) { return denyCancelled(context, 'cancel', 'ask_failed'); }
         logger.warn('governance_outcome', {
            ...context, action: 'deny', answeredBy: 'failure', reason: 'ask_failed',
         });
         return { decision: 'deny', outcome: 'errored' };
      }

      if ('invalid' === result.answer) {
         if (signal.aborted) { return denyCancelled(context, 'cancel', 'invalid_answer'); }
         logger.warn('governance_outcome', {
            ...context, action: 'deny', answeredBy: 'failure', reason: 'invalid_answer',
         });
         return { decision: 'deny', outcome: 'errored' };
      }

      // A late answer, Allow included, never becomes an approve.
      if (signal.aborted) { return denyCancelled(context, 'user'); }

      const outcome: Record<string, unknown> = {
         ...context, action: result.approved ? 'approve' : 'deny', answeredBy: 'user',
      };
      if ('cancelled' === result.answer) { outcome.reason = 'cancelled'; }
      if ('explain' === result.answer) { outcome.reason = 'explain'; }
      logger.info('governance_outcome', outcome);
      if ('cancelled' === result.answer) { return { decision: 'deny', outcome: 'cancelled' }; }
      if ('explain' === result.answer) { return { decision: 'deny', outcome: 'rejected', explain: true }; }
      return result.approved
         ? { decision: 'approve', outcome: 'allowed' }
         : { decision: 'deny',    outcome: 'rejected' };
   }

   /**
    * Decides one tool call a driver reports, and says how its card shows it. Governance
    * decides: approve and deny map straight through; an ask goes to the user, named by the
    * service's title. If governance itself fails the failure is logged and the call falls back
    * to an ask (noting that governance could not evaluate it). Built per turn over that
    * turn's session and context, so concurrent reports share no state.
    */
   async function decideToolCall(
      sessionId: string,
      report: ToolCallReport,
      cx: ClientContext,
      signal: AbortSignal,
      slot: UpdateSlot,
      cards: Cards,
      offerExplain: boolean,
   ): Promise<Decided> {
      const context = { sessionId, callId: ++callSeq };

      // After the abort: no evaluation, no detail update, no approval request.
      if (signal.aborted) { return denyCancelled(context, 'cancel'); }

      let decision: Decision;
      let note: string | undefined;
      try { decision = governance.evaluateToolCall(report, context); }
      catch {
         logger.warn('governance_decision', {
            ...context, kind: report.kind, action: 'ask', reason: 'evaluation_error',
         });
         decision = {
            action: 'ask', causes: [{ code: 'evaluation_error' }],
            details: { ...askDetails(report), command: report.command },
         };
         note     = GOVERNANCE_UNAVAILABLE_NOTE;
      }

      if ('approve' === decision.action) { return { decision: 'approve', outcome: 'approved' }; }
      if ('deny'    === decision.action) { return { decision: 'deny',    outcome: 'denied'   }; }

      // The title is agent-supplied display text: shown, labelled, never a command.
      const specifics: AskDetails = { ...decision.details, kind: report.kind, agentTitle: report.title };
      if (undefined !== note) { specifics.note = note; }

      // An abort during the lookup or the read ends the call before anything is shown.
      const made = await shownUnlessAborted(report, signal);
      if (undefined === made || signal.aborted) { return denyCancelled(context, 'cancel'); }
      const { title, blocks, notShown, joined } = made;
      const locations = usablePaths(report).map(path => ({ path }));
      const group     = askGroup({ notShown, causes: decision.causes ?? [], joined });
      const content   = askContent(report, blocks, group);
      const shown: AskShown = {
         kind: report.kind, title, ...(0 < locations.length ? { locations } : {}),
         ...(undefined !== content ? { content } : {}),
      };
      const card = {
         ...cards.askCard(report.id, specifics, shown), line: approvalLine(title, group, blocks),
      };
      return askForApproval(context, card, cx, signal, slot, offerExplain);
   }

   /**
    * Takes the call's place in the sink's order at once, so agent updates that arrive while
    * governance and the user decide leave after the ask detail and its request. A call whose
    * card was never sent announces it first. When the call is decided its card gets the
    * outcome. A call that needs no ask releases the place as it returns. A call that was not approved
    * joins the turn's `refused` list, for the gate of the changeover; a call the user rejected with
    * "Reject and ask why" carries that mark there.
    */
   async function handleToolCall(
      sessionId: string,
      report: ToolCallReport,
      cx: ClientContext,
      signal: AbortSignal,
      sink: UpdateSink,
      cards: Cards,
      refused: Refused[],
      offerExplain: boolean,
   ): Promise<ToolCallDecision> {
      const slot = sink.reserve();
      try {
         const { id } = report;
         if (undefined !== id) {
            const card = cards.announce(id, report);
            if (undefined !== card) { void slot.send(card); }
         }
         const { decision, outcome, explain } = await decideToolCall(
            sessionId, report, cx, signal, slot, cards, offerExplain,
         );
         if (isRefused(outcome)) {
            refused.push({ title: titleOf(report), outcome, ...(undefined === explain ? {} : { explain }) });
         }
         // Updates that arrived while the call was decided are already queued; the outcome follows.
         slot.release();
         if (undefined !== id) { void sink.send(cards.outcome(id, outcome)); }
         return decision;
      }
      finally { slot.release(); }
   }

   /**
    * The answer to a tool call a driver reports after its turn ended: deny, logged, never evaluated. The
    * call joins the turn's `refused` list, which the gate reads once the turn's text is delivered.
    */
   function denyAfterTurn(
      sessionId: string, report: ToolCallReport, refused: Refused[],
   ): Promise<ToolCallDecision> {
      refused.push({ title: titleOf(report), outcome: 'turn_ended' });
      logger.info('governance_outcome', {
         sessionId, callId: ++callSeq, action: 'deny', answeredBy: 'failure', reason: 'turn_ended',
      });
      return Promise.resolve('deny');
   }

   return { ask, handleToolCall, denyAfterTurn };
}

export type ToolCalls = ReturnType<typeof createToolCalls>;
