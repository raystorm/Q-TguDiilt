import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { call, gate } from '../../drivers/__tests__/fake-governed-driver.js';
import {
   type FakeAgent, createDiagnostics, fakeAgents,
} from '../../drivers/acp-driver-core/__tests__/acp-driver.helpers.js';
import { scriptFor } from '../../drivers/acp-driver-core/__tests__/permissions.helpers.js';
import { createCopilotAcpDriver } from '../../drivers/copilot-driver-acp.js';
import type { Driver, ToolCallReport } from '../../drivers/governed-driver.js';
import { createKiroAcpDriver } from '../../drivers/kiro-driver-acp.js';
import { createGovernanceEngine } from '../../governance/engine.js';
import {
   type Cx, begin, cardIds, createCx, createLogger, createScriptedDriver, deferred, denials, editReport,
   eventsOf, explain, lastTitled, makeAgent, newSessionArgs, playScript, reject, requestsOf, textParam,
} from './agent.helpers.js';

const ACP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The options of a request that belongs to a turn. The third one is the "Reject and ask why" answer. */
const THREE_OPTIONS = [
   { kind: 'allow_once',  name: 'Allow',              optionId: 'allow'   },
   { kind: 'reject_once', name: 'Reject',             optionId: 'reject'  },
   { kind: 'reject_once', name: 'Reject and ask why', optionId: 'explain' },
];

/** One call of each kind, with what its kind needs to be asked about and not denied. */
const KINDS: Array<[string, ToolCallReport]> = [
   ['read',    { kind: 'read',    title: 'Read a.ts', paths: ['/repo/a.ts'] }],
   ['edit',    editReport],
   ['delete',  { kind: 'delete',  title: 'Remove a.ts', paths: ['/repo/a.ts'] }],
   ['move',    { kind: 'move',    title: 'Move a.ts', paths: ['/repo/a.ts', '/repo/b.ts'] }],
   ['search',  { kind: 'search',  title: 'Search' }],
   ['execute', { kind: 'execute', title: 'Run', command: 'git status -s' }],
   ['fetch',   { kind: 'fetch',   title: 'Get docs' }],
   ['think',   { kind: 'think',   title: 'Plan' }],
   ['other',   { kind: 'other',   title: 'Switch mode' }],
];

/** An edit no rule covers, announced as the card `c1`, then asked about. */
const askedEdit = () => [
   call({ id: 'c1', kind: 'edit', title: 'Edit a.ts' }), gate({ ...editReport, id: 'c1' }),
];

describe('the request of a call in a turn', () => {
   it.each(KINDS)('[H] a %s call is offered the three options, in this order', async (_kind, report) => {
      const { cx } = await playScript([gate({ ...report, id: 'c1' })]);

      expect(requestsOf(cx)).toHaveLength(1);
      expect(requestsOf(cx)[0].params.options).toEqual(THREE_OPTIONS);
   });

   it('an ask outside a turn offers Allow and Reject only', async () => {
      const { agent } = makeAgent();
      const { sessionId } = await agent.newSession(newSessionArgs());
      const cx = createCx();

      await agent.ask({ sessionId }, { command: 'x', paths: [] }, cx);

      expect(requestsOf(cx)[0].params.options).toEqual(THREE_OPTIONS.slice(0, 2));
   });

   it('an answer "Reject and ask why" to an ask outside a turn is an invalid answer', async () => {
      const { agent } = makeAgent();
      const { sessionId } = await agent.newSession(newSessionArgs());
      const cx = createCx({ permission: explain });

      const decision = await agent.ask({ sessionId }, { command: 'x', paths: [] }, cx);

      expect(decision).toEqual({ approved: false, answer: 'invalid' });
   });
});

describe('the answer "Reject and ask why"', () => {
   it('[H] denies like a reject: the driver, the card and the log', async () => {
      const { cx, scripted, logger, sessionId } = await playScript(
         askedEdit(), { cx: createCx({ permission: explain }) },
      );

      expect(scripted.decisions).toEqual(['deny']);
      expect(lastTitled(cx, cardIds(cx)[0])).toMatchObject({
         title: 'Create /repo/a.ts - rejected by you', status: 'failed',
      });
      expect(eventsOf(logger, 'governance_outcome')).toMatchObject([
         { level: 'info', data: { sessionId, action: 'deny', answeredBy: 'user' } },
      ]);
   });

   // the option id must match exactly, and the name of the button is not an id
   it.each(['explain ', 'EXPLAIN', '', 'Reject and ask why'])(
      '[H] the option id %j is no answer: an errored deny', async optionId => {
         const cx = createCx({ permission: { outcome: 'selected', optionId } });

         const { cx: shown, scripted, logger } = await playScript(askedEdit(), { cx });

         expect(scripted.decisions).toEqual(['deny']);
         expect(lastTitled(shown, cardIds(shown)[0]).title).toBe(
            'Create /repo/a.ts - Approval process errored: request denied',
         );
         expect(eventsOf(logger, 'governance_outcome').map(entry => entry.data)).toMatchObject([
            { action: 'deny', answeredBy: 'failure', reason: 'invalid_answer' },
         ]);
      },
   );

   it('[H] a late answer after the abort is a cancel, logged as one, with nothing after it', async () => {
      const answer   = deferred<unknown>();
      const cx       = createCx({ respond: () => answer.promise });
      const scripted = createScriptedDriver();
      scripted.script(askedEdit());
      const { agent, logger, sessionId, turn } = await begin(scripted.driver, { cx });
      await vi.waitFor(() => expect(requestsOf(cx)).toHaveLength(1));
      await agent.cancel({ sessionId });

      answer.resolve({ outcome: explain });

      await expect(turn).resolves.toEqual({ stopReason: 'cancelled' });
      expect(scripted.decisions).toEqual(['deny']);
      expect(scripted.seen).toHaveLength(1);
      expect(lastTitled(cx, cardIds(cx)[0]).title).toBe('Create /repo/a.ts - cancelled');
      expect(eventsOf(logger, 'governance_outcome').map(entry => entry.data)).toEqual([
         { sessionId, callId: expect.any(Number), action: 'deny', answeredBy: 'user', reason: 'cancelled' },
      ]);
   });
});

describe('the log entry of an answer', () => {
   it('[H] says "Reject and ask why" for that call and not for a plain Reject in the same turn', async () => {
      const cx = createCx({ respond: (_params, index) => ({ outcome: 0 === index ? explain : reject }) });

      const { logger, sessionId } = await playScript([
         gate({ ...editReport, id: 'c1' }), gate({ ...editReport, id: 'c2', paths: ['/repo/b.ts'] }),
      ], { cx });

      expect(eventsOf(logger, 'governance_outcome').map(entry => entry.data)).toEqual([
         { sessionId, callId: expect.any(Number), action: 'deny', answeredBy: 'user', reason: 'explain' },
         { sessionId, callId: expect.any(Number), action: 'deny', answeredBy: 'user' },
      ]);
   });

   const ANSWERS: Array<[string, () => Cx]> = [
      ['the user allows', () => createCx()],
      ...denials.map(([name, client]): [string, () => Cx] => [name, client]),
   ];

   it.each(ANSWERS)('[H] %s: the entry does not say it', async (_name, client) => {
      const { logger } = await playScript([gate({ ...editReport, id: 'c1' })], { cx: client() });

      const reasons = eventsOf(logger, 'governance_outcome').map(entry => entry.data.reason);
      expect(reasons).toHaveLength(1);
      expect(reasons).not.toContain('explain');
   });

   it('[H] no entry holds the title, the command or the path of the call', async () => {
      const run: ToolCallReport = { kind: 'execute', title: 'OUTCOME-TITLE', command: 'echo OUTCOME-COMMAND' };
      const edit = { ...editReport, paths: ['/repo/OUTCOME-PATH.ts'] };

      const { logger } = await playScript([gate(run), gate(edit)], { cx: createCx({ permission: explain }) });

      const outcomes = eventsOf(logger, 'governance_outcome');
      expect(outcomes).toHaveLength(2);
      for (const canary of ['OUTCOME-TITLE', 'OUTCOME-COMMAND', 'OUTCOME-PATH']) {
         expect(JSON.stringify(outcomes)).not.toContain(canary);
      }
   });
});

/** The options Kiro offers with every permission request (recorded, kiro-cli 2.22.0). */
const KIRO_OPTIONS = [
   { optionId: 'accept',        name: 'Allow',        kind: 'allow_once' },
   { optionId: 'always-accept', name: 'Always allow', kind: 'allow_always' },
   { optionId: 'reject',        name: 'Deny',         kind: 'reject_once' },
   { optionId: 'always-reject', name: 'Always deny',  kind: 'reject_always' },
];

/** The options Copilot offers with every permission request (recorded, copilot 1.0.95). */
const COPILOT_OPTIONS = [
   { optionId: 'allow_once',   name: 'Allow',        kind: 'allow_once' },
   { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
   { optionId: 'reject_once',  name: 'Reject',       kind: 'reject_once' },
];

/** What Kiro's V3 server reports at initialize. */
const V3 = {
   protocolVersion: 1, authMethods: [],
   agentCapabilities: {
      sessionCapabilities: { list: {} }, _meta: { kiro: { extensionMethods: ['_kiro/example'] } },
   },
};

/** What each driver's agent sends for the call `touch x`, which the shipped config asks about. */
interface Downstream {
   name:      string;
   rejects:   string;
   options:   object[];
   callTitle: string;
   ask:       object;
   make:      (
      connect: ReturnType<typeof fakeAgents>['connect'], logger: ReturnType<typeof createLogger>,
      diagnostics: ReturnType<typeof createDiagnostics>,
   ) => Driver;
   prepare:   (agent: FakeAgent) => void;
}

const DOWNSTREAMS: Downstream[] = [
   {
      name: 'Kiro', rejects: 'reject', options: KIRO_OPTIONS, callTitle: 'touch x',
      ask:     { toolCallId: 'c1', title: 'touch x' },
      make:    (connect, logger, diagnostics) => createKiroAcpDriver({ connect, logger, diagnostics }),
      prepare: agent => { agent.respond('initialize', () => V3); },
   },
   {
      name: 'Copilot', rejects: 'reject_once', options: COPILOT_OPTIONS, callTitle: 'Run a shell command',
      ask:     {
         toolCallId: 'c1', kind: 'execute', status: 'pending', title: 'Run a shell command',
         rawInput: { command: 'touch x', commands: ['touch x'] },
      },
      make:    (connect, logger, diagnostics) => createCopilotAcpDriver({ connect, logger, diagnostics }),
      prepare: () => undefined,
   },
];

const outcomesSent = (agent: { received: any[] }) =>
   agent.received.filter(message => !('method' in message)).map(message => message.result?.outcome);

describe.each(DOWNSTREAMS)('the $name driver behind the shipped governance config', downstream => {
   it('[H] the answer "Reject and ask why" reaches the agent as its reject option, never an always option',
      async () => {
         const { agents, connect } = fakeAgents(1);
         const agent = agents[0];
         downstream.prepare(agent);
         const logger      = createLogger();
         const governance  = createGovernanceEngine({
            configPath: join(ACP_ROOT, 'governance', 'config.yaml'), logger,
         });
         const driver      = downstream.make(connect, logger, createDiagnostics());
         const cx          = createCx({ permission: explain });

         const script = scriptFor(agent, []);
         let asked = false;
         agent.respond('session/prompt', async () => {
            // the follow-up is a second prompt to the agent; it does not ask again
            if (asked) { return { stopReason: 'end_turn' }; }
            asked = true;
            await script.call({
               toolCallId: 'c1', kind: 'execute', title: downstream.callTitle, status: 'pending',
               rawInput: { command: 'touch x' },
            });
            await script.ask(downstream.ask, downstream.options);
            return { stopReason: 'end_turn' };
         });

         const made = makeAgent({ driver, logger, governance });
         const s    = await made.agent.newSession(newSessionArgs());
         await made.agent.prompt({ sessionId: s.sessionId, ...textParam('go') }, cx);

         expect(requestsOf(cx)).toHaveLength(1);
         expect(requestsOf(cx)[0].params.options).toEqual(THREE_OPTIONS);
         expect(outcomesSent(agent)).toEqual([{ outcome: 'selected', optionId: downstream.rejects }]);
         const prompts = agent.received.filter(
            message => 'method' in message && 'session/prompt' === message.method,
         );
         expect(prompts).toHaveLength(2);
         const closing = driver.close();
         agent.exit(0);
         await closing;
      },
   );
});
