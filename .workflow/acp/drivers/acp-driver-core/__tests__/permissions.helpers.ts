import { vi } from 'vitest';
import type { GovernanceConfig } from '../../../governance/types.js';
import type { DiffBlock, Driver, ToolCallDecision, ToolCallReport } from '../../governed-driver.js';
import type { AcpPolicy } from '../types.js';
import { flush, makeDriver, type FakeAgent } from './acp-driver.helpers.js';

export const SESSION = 'agent-sess-1';

export const ALLOW  = { optionId: 'allow',  name: 'Allow',  kind: 'allow_once' };
export const REJECT = { optionId: 'reject', name: 'Reject', kind: 'reject_once' };

export const CANCELLED = { outcome: 'cancelled' };
export const picked    = (optionId: string) => ({ outcome: 'selected', optionId });

/** Governance with nothing configured: everything a report allows is approved. */
export const APPROVE_BY_DEFAULT: GovernanceConfig = { rules: [], default: 'approve' };

/** Governance with nothing configured, asking about everything a report allows. */
export const ASK_BY_DEFAULT: GovernanceConfig = { rules: [], default: 'ask' };

export type Decide = (report: ToolCallReport) => Promise<ToolCallDecision>;
export const approve: Decide = async () => 'approve';
export const deny:    Decide = async () => 'deny';

/** What the agent does during one prompt. */
export interface Script {
   agent:   FakeAgent;
   /** The reports the handler has been asked about so far. */
   reports: ToolCallReport[];
   /** Sends a `tool_call` notification. */
   call:    (fields: object) => Promise<void>;
   /** Sends a `tool_call_update` notification. */
   update:  (fields: object) => Promise<void>;
   /** Sends a permission request, with `meta` as its own `_meta` when given; resolves with the response. */
   ask:     (toolCall: object, options?: object[], meta?: unknown) => Promise<any>;
}

export function scriptFor(agent: FakeAgent, reports: ToolCallReport[]): Script {
   const notify = (update: object) => agent.notify('session/update', { sessionId: SESSION, update });
   return {
      agent,
      reports,
      call:   fields => notify({ sessionUpdate: 'tool_call', title: '', ...fields }),
      update: fields => notify({ sessionUpdate: 'tool_call_update', ...fields }),
      ask:    (toolCall, options = [ALLOW, REJECT], meta) =>
         agent.request('session/request_permission', {
            sessionId: SESSION, toolCall, options, ...(undefined === meta ? {} : { _meta: meta }),
         }),
   };
}

/**
 * Runs one turn on `driver`, in which its `agent` does `script`. `decide` answers every request
 * the handler is asked about (null: no handler at all). Returns what the handler saw and
 * whatever the script returned.
 */
export async function playTurn(
   driver: Driver, agent: FakeAgent, script: (s: Script) => Promise<unknown>, decide: Decide | null = approve,
) {
   const reports: ToolCallReport[] = [];
   let scripted: any;
   agent.respond('session/prompt', async () => {
      scripted = await script(scriptFor(agent, reports));
      await flush();
      return { stopReason: 'end_turn' };
   });
   const onToolCall = null === decide
      ? undefined
      : (report: ToolCallReport) => { reports.push(report); return decide(report); };
   const result = await driver.execute('go', undefined === onToolCall ? {} : { onToolCall });
   return { result, reports, scripted };
}

/** Runs one turn on a fresh core driver, which has `policy` when given. */
export async function runTurn(
   script: (s: Script) => Promise<unknown>, decide: Decide | null = approve, policy?: AcpPolicy,
) {
   const { driver, agents, logger } = makeDriver(1, undefined, policy);
   const agent = agents[0];
   return { ...(await playTurn(driver, agent, script, decide)), logger, agent };
}

export const unrequested = (logger: ReturnType<typeof makeDriver>['logger']) =>
   logger.warn.mock.calls.filter(([event]) => 'governance_unrequested' === event);

/** A diff as the agent sends it, and as the report keeps it. */
export const entry = (path: string, oldText: string | null, newText: string) =>
   ({ type: 'diff', path, oldText, newText });
export const block = (path: string, oldText: string | null, newText: string): DiffBlock =>
   ({ path, oldText, newText });

export const ONE_ENTRY = entry('/r/a.ts', 'one', 'two');
export const ONE_BLOCK = block('/r/a.ts', 'one', 'two');
/** What governance reads for `ONE_ENTRY`: the flattened text. */
export const ONE_DIFF  = '--- /r/a.ts\none\n+++ /r/a.ts\ntwo';

export const MAPPED    = block('/r/m.ts', 'old', 'new');
export const RAW_INPUT = { path: '/r/m.ts', oldStr: 'old', newStr: 'new' };

/** A mapping that returns `result` and keeps its calls. */
export const mappingOf = (result: unknown) =>
   vi.fn((_rawInput: unknown, _meta: unknown): unknown => result);
