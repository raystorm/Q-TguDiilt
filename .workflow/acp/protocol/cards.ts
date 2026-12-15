/**
 * Tool-call cards: how a turn's tool calls are shown in the chat. One instance per turn,
 * dropped when the turn ends, so no state crosses turns or chats. It maps the agent's call id
 * to the card id, builds the ACP `tool_call` (first sight of an id) or `tool_call_update`, and
 * remembers each card's title base and outcome, so the outcome survives a later retitle. The title
 * base is the agent's last title until the call is asked; from then on it is the title the ask
 * showed, and the agent's titles no longer reach the card. A card shows only what identifies the
 * call (kind, title, status, paths, the command), never a diff, other raw input or content; the
 * one exception is the detail an ask sends, which carries the specifics and its content: the
 * sentences that say why it asks, and the diff when it has one to send. The outcome update
 * carries no content.
 */
import type { ToolCallContent } from '@agentclientprotocol/sdk';
import type { ToolCallKind, ToolCallReport, TurnUpdate } from '../drivers/governed-driver.js';
import type { AskDetails } from '../shared/types.js';

/** How governance finished with a call; the title of its card ends with the phrase. */
export const OUTCOME = {
   approved:  'approved by governance',
   denied:    'denied by governance',
   allowed:   'allowed by you',
   rejected:  'rejected by you',
   cancelled: 'cancelled',
   errored:   'Approval process errored: request denied',
} as const;

export type Outcome = keyof typeof OUTCOME;

/** The outcomes that also mark the card failed. */
const FAILED: ReadonlySet<Outcome> = new Set<Outcome>(['denied', 'rejected', 'errored']);

/** The title text of a card the agent gave no title. */
const NO_TITLE = 'Tool call';

/** The title of an ask's card of its own when the specifics hold no command. */
const ASK_TITLE = 'Requested action';

type CallUpdate = Extract<TurnUpdate, { type: 'tool_call' }>;

/** What an ask shows of the call: the title the service made, the kind, every path, the diff. */
export interface AskShown {
   kind:       ToolCallKind;
   title:      string;
   locations?: Array<{ path: string }>;
   content?:   ToolCallContent[];
}

/** The fields the detail update and the approval request both carry. */
export interface AskToolCall extends AskShown {
   toolCallId: string;
   rawInput:   AskDetails;
}

/**
 * What an ask sends before its request: the update that carries the specifics, its card, the
 * `toolCall` the request names it with, and the chat line that repeats the title and shows the
 * diff. An ask outside a turn has no `toolCall` and no line.
 */
export interface AskCard {
   update:      unknown;
   toolCallId?: string;
   toolCall?:   AskToolCall;
   line?:       unknown;
}

const titled = (title: string | undefined, outcome: Outcome) =>
   `${title ?? NO_TITLE} - ${OUTCOME[outcome]}`;

/** An ask's card of its own: the specifics on a pending card. Without an id when none is given. */
export function ownCard(specifics: AskDetails, toolCallId?: string) {
   return {
      sessionUpdate: 'tool_call',
      ...(undefined !== toolCallId ? { toolCallId } : {}),
      status:        'pending',
      title:         specifics.command ?? ASK_TITLE,
      rawInput:      specifics,
   };
}

export function createCards(turn: number) {
   /** Per agent call id; being in the map means the card was sent. */
   const known = new Map<string, { title?: string; outcome?: Outcome; asked?: boolean }>();
   let ownSeq = 0;
   const idOf = (id: string) => `t${turn}:${id}`;

   /** Builds the update for a driver update; only what the driver update carried is set. */
   function render(update: CallUpdate) {
      const first = !known.has(update.id);
      const entry = known.get(update.id) ?? {};
      known.set(update.id, entry);

      const fields: Record<string, unknown> = {};
      if (undefined !== update.kind) { fields.kind = update.kind; }
      // Once the call was asked, its title is the one the ask showed.
      if (undefined !== update.title && !entry.asked) {
         entry.title  = update.title;
         fields.title = undefined === entry.outcome
            ? update.title : titled(update.title, entry.outcome);
      }
      if (undefined !== update.status) {
         fields.status = 'running' === update.status ? 'in_progress' : update.status;
      }
      if (undefined !== update.paths)   { fields.locations = update.paths.map(path => ({ path })); }
      if (undefined !== update.command) { fields.rawInput = { command: update.command }; }

      const base = { toolCallId: idOf(update.id), ...fields };
      return first
         ? { sessionUpdate: 'tool_call', ...base, title: fields.title ?? NO_TITLE }
         : { sessionUpdate: 'tool_call_update', ...base };
   }

   return {
      idOf,
      render,

      /** The card for a report whose id was never sent; nothing when it was. */
      announce(id: string, report: ToolCallReport) {
         if (known.has(id)) { return undefined; }
         return render({
            type: 'tool_call', id, kind: report.kind, title: report.title,
            ...(undefined !== report.paths   ? { paths: report.paths }     : {}),
            ...(undefined !== report.command ? { command: report.command } : {}),
         });
      },

      /** The one outcome update of a call: the new title, and the failure status when it failed. */
      outcome(id: string, outcome: Outcome) {
         const entry = known.get(id) ?? {};
         known.set(id, entry);
         entry.outcome = outcome;
         return {
            sessionUpdate: 'tool_call_update',
            toolCallId:    idOf(id),
            title:         titled(entry.title, outcome),
            ...(FAILED.has(outcome) ? { status: 'failed' } : {}),
         };
      },

      /**
       * What an ask sends: the title, kind, paths and specifics as an update on the call's card,
       * or, for a call with no id, a card of its own with an id the service makes. The request
       * names the call with the same fields. A call with an id is marked asked, and its title base
       * becomes the title shown, so the outcome keeps what the user was asked.
       */
      askCard(id: string | undefined, specifics: AskDetails, shown: AskShown): AskCard {
         const toolCallId = undefined !== id ? idOf(id) : `t${turn}.ask${++ownSeq}`;
         const toolCall: AskToolCall = { toolCallId, ...shown, rawInput: specifics };
         if (undefined === id) {
            const update = { sessionUpdate: 'tool_call', status: 'pending', ...toolCall };
            return { update, toolCallId, toolCall };
         }
         const entry = known.get(id) ?? {};
         known.set(id, entry);
         entry.asked = true;
         entry.title = shown.title;
         const update = { sessionUpdate: 'tool_call_update', ...toolCall };
         return { update, toolCallId, toolCall };
      },
   };
}

export type Cards = ReturnType<typeof createCards>;
