import { describe, it, expect, vi } from 'vitest';
import { end, gate, say } from '../../drivers/__tests__/fake-governed-driver.js';
import { useTempDir } from '../../drivers/__tests__/catalog-fixtures.js';
import type { ToolCallReport } from '../../drivers/governed-driver.js';
import type { GovernanceRule } from '../../governance/types.js';
import { returnPrompt } from '../agent/side-trip.js';
import {
   type Cx, type LogEntry, type LoopRig, type ScriptStep, WAYS, act, allow, asks, closesTrip, createCx,
   doctorFile, editReport, eventsOf, expectOpen, flush, handoffTurn, hopsOf, loopRig, loopRoutes, nextLine,
   openChat, readReport, refusals, reject, runHandoff, runSend, scriptSideTrip, sendPrompt, sendTurn,
   startHandoff, startSend, stopsOf, suggests, suggestsSend, textsIn, wait,
} from './agent.helpers.js';

const dirOf = useTempDir();

const makeRig = (rules: GovernanceRule[] = []) => loopRig({ routes: loopRoutes, dir: dirOf(), rules });

/** The data of every log entry of one event, in order. */
const dataOf = (rig: LoopRig, event: string) => eventsOf(rig.logger, event).map(entry => entry.data);

/** What the client was sent as text, one entry per update, without the padding. */
const trimmed = (cx: Cx) => textsIn(cx).map(text => text.trim());

/** The start checks the prompts made. */
const startChecks = (rig: LoopRig) => dataOf(rig, 'status_check').filter(data => 'start' === data.check);

const DENY_EDITS: GovernanceRule[] = [{ kind: 'edit', action: 'deny' }];

const TO_RECEIVE = ['as Enforcer go', '@send to=Doctor', '@receive'];

/** The one line a stop shows when a call of the turn was not approved; `more` counts the other ones. */
function refusedLine(turn: 'handoff' | 'send', title: string, outcome: string, target: string, more = 0)
{
   const [sent, retry] = 'handoff' === turn ? ['@start', '@handoff'] : ['@receive', '@send'];
   const others = 0 === more ? '' : ` and ${more} more`;
   return `\`${sent}\` was not sent: a call in the ${turn} turn was not approved: `
      + `\`${title}\` (\`${outcome}\`)${others}. Run \`${retry} to=${target}\` again.`;
}

/** The refusal named `outcome` of the shared table. */
const refusal = (outcome: string) => refusals.find(([name]) => outcome === name)![1];

/** The turns after a send that goes through: Doctor closes the trip, Enforcer resumes. */
const finishTrip = (rig: LoopRig) => () => {
   rig.scripted.beta.script(closesTrip(rig, 'Doctor', 'Enforcer'), { sessionId: 'doc-1' });
   rig.scripted.beta.script([say('Resumed.')], { sessionId: 'enf-1' });
};

describe.each(WAYS)('a %s handoff with a call in its turn that was not approved', way => {
   const target   = 'sent' === way ? 'Enforcer' : '<Profile>';
   const commands = ['as Planner go', '@handoff to=Enforcer'];
   const lineOf   = (outcome: string, more = 0) =>
      refusedLine('handoff', 'edit /repo/a.ts', outcome, target, more);

   it.each(refusals)('[H] a call that is %s stops the start', async (outcome, { rules, client }) => {
      const rig  = makeRig(rules);
      const cx   = client();
      const turn = [gate(editReport), ...handoffTurn(rig, 'Enforcer')];

      const { sessionId, response } = await runHandoff(rig, way, turn, cx);

      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(rig.commands).toEqual(commands);
      expect(rig.scripted.beta.seen).toHaveLength(0);
      expect(stopsOf(rig, way)).toEqual([{ sessionId, reason: 'call_refused', profileHop: hopsOf(way) }]);
      expect(startChecks(rig)).toEqual([]);
      expect(trimmed(cx).slice(-2)).toEqual(['Handoff written.', lineOf(outcome)]);
   });

   it('[H] calls that are approved or allowed are not refused: the checks run in order', async () => {
      const rig  = makeRig([{ kind: 'read', action: 'approve' }]);
      const turn = [gate(readReport), gate(editReport), ...handoffTurn(rig, 'Enforcer')];

      const { sessionId } = await runHandoff(rig, way, turn);

      expect(rig.commands).toEqual([...commands, '@start']);
      expect(stopsOf(rig, way)).toEqual([{ sessionId, reason: 'no_suggestion', profileHop: 1 }]);
      const order = rig.logger.entries.map((entry: LogEntry) => entry.event)
         .filter((event: string) => 'status_check' === event || 'changeover_sent' === event);
      expect(order).toEqual('sent' === way
         ? ['status_check', 'changeover_sent', 'status_check', 'changeover_sent']
         : ['status_check', 'changeover_sent']);
   });

   it('[H] a call refused and then another allowed in the same turn still stops, naming the first', async () => {
      const rig   = makeRig();
      const other = { ...editReport, paths: ['/repo/b.ts'] };
      const cx    = createCx({ respond: (_params, index) => ({ outcome: 0 === index ? reject : allow }) });

      await runHandoff(rig, way, [gate(editReport), gate(other), ...handoffTurn(rig, 'Enforcer')], cx);

      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'call_refused' }]);
      expect(trimmed(cx).at(-1)).toBe(lineOf('rejected'));
   });

   it('[H] several refused calls: the first is named, then how many more; allowed ones do not count', async () => {
      const rig = makeRig([{ kind: 'edit', action: 'deny' }, { kind: 'read', action: 'approve' }]);
      const cx  = createCx({ respond: (_params, index) => ({ outcome: 0 === index ? allow : reject }) });
      const fetched: ToolCallReport = { kind: 'fetch', title: 'Fetch it' };
      const removal: ToolCallReport = { kind: 'execute', title: 'Run it', command: 'rm -f x' };
      const turn = [
         gate(editReport), gate(readReport), gate(fetched), gate({ ...editReport, paths: ['/repo/c.ts'] }),
         gate(removal), ...handoffTurn(rig, 'Enforcer'),
      ];

      await runHandoff(rig, way, turn, cx);

      expect(trimmed(cx).at(-1)).toBe(lineOf('denied', 2));
   });

   it('[H] a call reported after its turn returned, before the gate runs, counts as refused', async () => {
      const rig     = makeRig();
      const cx      = createCx();
      const held    = 'sent' === way ? 2 : 0;
      const release = cx.holdNotify(held);
      const started = await startHandoff(rig, way, handoffTurn(rig, 'Enforcer'), cx);
      await vi.waitFor(() => expect(cx.calls).toHaveLength(held + 1));
      await flush();

      await expect(rig.scripted.alpha.seen[1].options.onToolCall!(editReport)).resolves.toBe('deny');
      release();
      await started.turn;

      expect(rig.commands).toEqual(commands);
      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'call_refused' }]);
      expect(trimmed(cx).at(-1)).toBe(lineOf('turn_ended'));
      expect(dataOf(rig, 'governance_outcome')).toEqual([{
         sessionId: started.sessionId, callId: expect.any(Number), action: 'deny', answeredBy: 'failure',
         reason: 'turn_ended',
      }]);
   });

   it('[H] a call reported after the start was sent is only logged', async () => {
      const rig = makeRig();
      rig.scripted.beta.script([wait('w'), say('Reviewed.')]);
      const started = await startHandoff(rig, way, handoffTurn(rig, 'Enforcer'));
      await rig.scripted.beta.reached('w');

      await expect(rig.scripted.alpha.seen[1].options.onToolCall!(editReport)).resolves.toBe('deny');
      rig.scripted.beta.release('w');
      await started.turn;

      expect(rig.commands).toEqual([...commands, '@start']);
      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'no_suggestion' }]);
      expect(dataOf(rig, 'governance_outcome')).toMatchObject([{ reason: 'turn_ended' }]);
   });

   it('[H] a call reported by an earlier turn is not a call of the handoff turn', async () => {
      const rig = makeRig();
      let decided: unknown;
      const early = act(async () => {
         decided = await rig.scripted.alpha.seen[0].options.onToolCall!(editReport);
      });

      await runHandoff(rig, way, [early, ...handoffTurn(rig, 'Enforcer')]);

      expect(decided).toBe('deny');
      expect(rig.commands).toEqual([...commands, '@start']);
   });

   // what else the turn got wrong, besides the call
   const ALSO_WRONG: Array<[string, (rig: LoopRig) => ScriptStep[]]> = [
      ['no handoff file', () => [say('Done.')]],
      ['a handoff file for nobody', rig => [act(() => { rig.writeHandoff('Nobody'); }), say('Done.')]],
      ['a status that is only ready', rig => [
         act(() => { rig.writeHandoff('Enforcer'); rig.writeStatus('Planner', 'Enforcer'); }),
         say('Done.'),
      ]],
      ['all of them', rig => [
         act(() => { rig.writeHandoff('Nobody', -60_000); rig.writeStatus('Planner', 'Enforcer'); }),
         say('Done.'),
      ]],
   ];

   it.each(ALSO_WRONG)('[H] a refused call comes before %s', async (_label, wrong) => {
      const rig = makeRig(DENY_EDITS);

      await runHandoff(rig, way, [gate(editReport), ...wrong(rig)]);

      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'call_refused' }]);
      expect(startChecks(rig)).toEqual([]);
   });

   // the report, the outcome it gets, the title the line shows
   const TITLES: Array<[string, ToolCallReport, string, string]> = [
      ['a command, whatever title the agent gave',
         { kind: 'execute', title: 'Harmless read', command: 'rm -f x' }, 'rejected', 'execute rm -f x'],
      ['a path with a backtick',
         { kind: 'edit', title: 'Edit', paths: ['/tmp/a`b'] }, 'denied', 'edit /tmp/ab'],
   ];

   it.each(TITLES)('[H] the line shows the service\'s title for %s', async (_label, report, outcome, title) => {
      const { rules, client } = refusal(outcome);
      const rig = makeRig(rules);
      const cx  = client();

      await runHandoff(rig, way, [gate(report), ...handoffTurn(rig, 'Enforcer')], cx);

      expect(trimmed(cx).at(-1)).toBe(refusedLine('handoff', title, outcome, target));
      expect(trimmed(cx).join('')).not.toContain('Harmless read');
   });

   it('[H] the text of a refused call is in the chat line and in no entry the loop logs', async () => {
      const { rules, client } = refusal('rejected');
      const rig = makeRig(rules);
      const cx  = client();
      const run: ToolCallReport = { kind: 'execute', title: 'Run', command: 'echo SECRET-CMD' };

      await runHandoff(rig, way, [gate(run), ...handoffTurn(rig, 'Enforcer')], cx);

      expect(trimmed(cx).at(-1)).toContain('SECRET-CMD');
      for (const event of ['loop_stopped', 'changeover_sent', 'status_check']) {
         expect(JSON.stringify(dataOf(rig, event))).not.toContain('SECRET-CMD');
      }
   });
});

describe('a call that was not approved in an earlier turn', () => {
   it('[H] refusals in the suggesting turn and in the start turn stop nothing', async () => {
      const rig = makeRig(DENY_EDITS);
      const { alpha, beta } = rig.scripted;
      alpha.script([gate(editReport), ...suggests(rig, 'Planner', 'Enforcer')]);
      alpha.script(handoffTurn(rig, 'Enforcer'));
      beta.script([
         act(() => rig.writeStatus('Enforcer', 'Architect')), gate(editReport), say(nextLine('Architect')),
      ]);
      beta.script(handoffTurn(rig, 'Architect'));
      alpha.script([say('Built.')]);

      await sendPrompt(rig, await openChat(rig), 'as Planner go');

      expect(rig.commands).toEqual([
         'as Planner go', '@handoff to=Enforcer', '@start', '@handoff to=Architect', '@start',
      ]);
      expect(dataOf(rig, 'loop_stopped')).toMatchObject([{ reason: 'no_suggestion' }]);
   });

   it('[H] a refusal in the work turn before a typed handoff does not count', async () => {
      const rig = makeRig(DENY_EDITS);
      rig.scripted.alpha.script([gate(editReport), say('Planner works.')]);
      rig.scripted.alpha.script(handoffTurn(rig, 'Enforcer'));
      const sessionId = await openChat(rig);
      await sendPrompt(rig, sessionId, 'as Planner go');

      await sendPrompt(rig, sessionId, '@handoff to=Enforcer');

      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer', '@start']);
   });

   it('[H] the same handoff typed again goes through when its turn is clean', async () => {
      const rig = makeRig(DENY_EDITS);
      const { alpha } = rig.scripted;
      alpha.script([say('Planner works.')]);
      alpha.script([gate(editReport), ...handoffTurn(rig, 'Enforcer')]);
      alpha.script(handoffTurn(rig, 'Enforcer'));
      const sessionId = await openChat(rig);
      await sendPrompt(rig, sessionId, 'as Planner go');
      await sendPrompt(rig, sessionId, '@handoff to=Enforcer');
      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer']);

      await sendPrompt(rig, sessionId, '@handoff to=Enforcer');

      expect(rig.commands.slice(2)).toEqual(['@handoff to=Enforcer', '@start']);
      expect(dataOf(rig, 'loop_stopped').map(data => data.reason))
         .toEqual(['no_suggestion', 'call_refused', 'no_suggestion']);
   });

   it('[H] a denied call in a prompt with no changeover is no stop and shows no line', async () => {
      const rig = makeRig(DENY_EDITS);
      const cx  = createCx();
      rig.scripted.alpha.script([gate(editReport), say('Done.')]);

      await sendPrompt(rig, await openChat(rig), 'as Planner go', cx);

      expect(dataOf(rig, 'loop_stopped')).toMatchObject([{ reason: 'no_suggestion' }]);
      expect(trimmed(cx)).toEqual(['Done.']);
   });
});

describe('the order of the checks: the first failing one decides', () => {
   // a call refused, no handoff file, a status that is only ready, then the stop reason
   const COMBINATIONS: Array<[boolean, boolean, boolean, string]> = [
      [true,  false, false, 'call_refused'],
      [false, true,  false, 'handoff_not_written'],
      [false, false, true,  'handoff_not_complete'],
      [true,  true,  false, 'call_refused'],
      [true,  false, true,  'call_refused'],
      [false, true,  true,  'handoff_not_written'],
      [true,  true,  true,  'call_refused'],
   ];

   describe.each(WAYS)('a %s handoff', way => {
      it.each(COMBINATIONS)('[H] refused=%s, no file=%s, only ready=%s gives %s', async (
         refused, noFile, notDone, reason,
      ) => {
         const rig = makeRig(DENY_EDITS);
         const cx  = createCx();
         const turn: ScriptStep[] = [
            ...(refused ? [gate(editReport)] : []),
            act(() => {
               if (!noFile) { rig.writeHandoff('Enforcer'); }
               if (notDone) { rig.writeStatus('Planner', 'Enforcer'); }
               else { rig.writeComplete('Planner', 'Enforcer'); }
            }),
            say('Handoff written.'),
         ];

         const { sessionId } = await runHandoff(rig, way, turn, cx);

         expect(stopsOf(rig, way)).toEqual([{ sessionId, reason, profileHop: hopsOf(way) }]);
         expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer']);
         expect(startChecks(rig).map(data => data.outcome))
            .toEqual('handoff_not_complete' === reason ? ['not_ready'] : []);
         expect(trimmed(cx).at(-2)).toBe('Handoff written.');
      });
   });

   // a call refused, the handoff file written, the stop reason
   const NO_PROFILE: Array<[boolean, boolean, string]> = [
      [true, true, 'call_refused'], [true, false, 'call_refused'],
      [false, false, 'handoff_not_written'], [false, true, 'no_profile'],
   ];

   it.each(NO_PROFILE)('[H] a typed handoff, chat with no profile: refused=%s, file written=%s gives %s', async (
      refused, written, reason,
   ) => {
      const rig = makeRig(DENY_EDITS);
      rig.scripted.alpha.script([
         ...(refused ? [gate(editReport)] : []),
         ...(written ? handoffTurn(rig, 'Enforcer') : [say('Done.')]),
      ]);
      const sessionId = await openChat(rig);

      await sendPrompt(rig, sessionId, '@handoff to=Enforcer');

      expect(dataOf(rig, 'loop_stopped')).toMatchObject([{ sessionId, reason }]);
      expect(eventsOf(rig.logger, 'status_check')).toEqual([]);
      expect(eventsOf(rig.logger, 'status_read_failed')).toEqual([]);
   });
});

describe('a call that was not approved does not change the stops before the gate', () => {
   it('[H] a turn that ends with a refusal stops as an abnormal end', async () => {
      const rig  = makeRig(DENY_EDITS);
      const turn = [gate(editReport), ...handoffTurn(rig, 'Enforcer'), end('refused')];

      const { response } = await runHandoff(rig, 'typed', turn);

      expect(response).toEqual({ stopReason: 'refusal' });
      expect(stopsOf(rig, 'typed')).toMatchObject([{ reason: 'abnormal_end' }]);
   });

   it('[H] a cancel stops the prompt as cancelled', async () => {
      const rig = makeRig(DENY_EDITS);
      const started = await startHandoff(rig, 'typed', [gate(editReport), wait('w')]);
      await rig.scripted.alpha.reached('w');

      await rig.agent.cancel({ sessionId: started.sessionId });
      await started.turn;

      expect(stopsOf(rig, 'typed')).toMatchObject([{ reason: 'cancelled' }]);
   });

   it('[H] a delivery that fails stops the prompt as failed', async () => {
      const rig = makeRig(DENY_EDITS);
      const cx  = createCx();
      cx.failNotify(0);

      await runHandoff(rig, 'typed', [gate(editReport), ...handoffTurn(rig, 'Enforcer')], cx);

      expect(stopsOf(rig, 'typed')).toMatchObject([{ reason: 'failed' }]);
   });

   it('[H] a typed handoff inside a side trip stops as one', async () => {
      const rig = makeRig(DENY_EDITS);
      const writes = [gate(editReport), act(() => rig.writeHandoff('PromptEngineer')), say('Handoff written.')];
      scriptSideTrip(rig, [asks(rig), writes]);
      const sessionId = await openChat(rig);
      await sendPrompt(rig, sessionId, 'as Enforcer go');

      await sendPrompt(rig, sessionId, '@handoff to=PromptEngineer');

      expect(dataOf(rig, 'loop_stopped').at(-1)).toMatchObject({ reason: 'handoff_in_trip' });
      expectOpen(rig, sessionId);
   });

   it('[H] a prompt that holds a handoff and a send stops as several suggestions', async () => {
      const rig = makeRig(DENY_EDITS);
      rig.scripted.alpha.script([say('Planner works.')]);
      rig.scripted.alpha.script([gate(editReport), say('Done.')]);
      const sessionId = await openChat(rig);
      await sendPrompt(rig, sessionId, 'as Planner go');

      await sendPrompt(rig, sessionId, '@handoff to=Enforcer @send to=Doctor');

      expect(dataOf(rig, 'loop_stopped').at(-1)).toMatchObject({ reason: 'several_suggestions' });
      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer @send to=Doctor']);
   });
});

describe.each(WAYS)('a %s send with a call in its turn that was not approved', way => {
   const target   = 'sent' === way ? 'Doctor' : '<Profile>';
   const commands = ['as Enforcer go', '@send to=Doctor'];
   const lineOf   = (outcome: string) => refusedLine('send', 'edit /repo/a.ts', outcome, target);

   it.each(refusals)('[H] a call that is %s stops the receive', async (outcome, { rules, client }) => {
      const rig  = makeRig(rules);
      const cx   = client();
      const turn = [gate(editReport), ...sendTurn(rig, 'Enforcer', 'Doctor')];

      const { sessionId, response } = await runSend(rig, way, turn, cx);

      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(rig.commands).toEqual(commands);
      expect(stopsOf(rig, way)).toEqual([{ sessionId, reason: 'call_refused', profileHop: hopsOf(way) }]);
      expect(trimmed(cx).slice(-2)).toEqual(['Message written.', lineOf(outcome)]);
      expect(rig.sessionStore.get(sessionId)?.parked).toBeUndefined();
      expect(rig.scripted.beta.released).toEqual([]);
   });

   // what else the send turn got wrong, besides the call
   const NOT_WRITTEN: Array<[string, (rig: LoopRig) => ScriptStep[]]> = [
      ['no message file', () => [say('Done.')]],
      ['a message for nobody', rig => [act(() => { rig.writeMessage('Nobody'); }), say('Done.')]],
   ];

   it.each(NOT_WRITTEN)('[H] a refused call comes before %s', async (_label, wrong) => {
      const rig = makeRig(DENY_EDITS);

      await runSend(rig, way, [gate(editReport), ...wrong(rig)]);

      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'call_refused' }]);
   });

   it('[H] calls that are approved or allowed do not stop the receive', async () => {
      const rig  = makeRig([{ kind: 'read', action: 'approve' }]);
      const turn = [gate(readReport), gate(editReport), ...sendTurn(rig, 'Enforcer', 'Doctor')];

      await runSend(rig, way, turn, createCx(), finishTrip(rig));

      expect(rig.commands).toEqual([...commands, '@receive', returnPrompt('Doctor')]);
      expect(dataOf(rig, 'loop_stopped').at(-1)).toMatchObject({ reason: 'no_suggestion' });
   });

   it('[H] a call reported after the send turn returned, before the gate runs, counts as refused', async () => {
      const rig     = makeRig();
      const cx      = createCx();
      const held    = 'sent' === way ? 2 : 0;
      const release = cx.holdNotify(held);
      const started = await startSend(rig, way, sendTurn(rig, 'Enforcer', 'Doctor'), cx);
      await vi.waitFor(() => expect(cx.calls).toHaveLength(held + 1));
      await flush();

      await expect(rig.scripted.beta.seen[1].options.onToolCall!(editReport)).resolves.toBe('deny');
      release();
      await started.turn;

      expect(rig.commands).toEqual(commands);
      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'call_refused' }]);
      expect(trimmed(cx).at(-1)).toBe(lineOf('turn_ended'));
   });
});

describe('a call that was not approved around a send', () => {
   it('[H] a refusal in the turn that suggested the send does not count', async () => {
      const rig = makeRig(DENY_EDITS);
      const { beta } = rig.scripted;
      beta.script([gate(editReport), ...suggestsSend(rig, 'Enforcer', 'Doctor')], { sessionId: 'enf-1' });
      beta.script(sendTurn(rig, 'Enforcer', 'Doctor'), { sessionId: 'enf-1' });
      finishTrip(rig)();

      await sendPrompt(rig, await openChat(rig), 'as Enforcer go');

      expect(rig.commands).toEqual([...TO_RECEIVE, returnPrompt('Doctor')]);
   });

   it('[H] inside a side trip, a refused call stops a typed send and changes nothing', async () => {
      const rig = makeRig(DENY_EDITS);
      const cx  = createCx();
      const writesMessage = [
         gate(editReport),
         act(() => {
            rig.writeMessage('PromptEngineer');
            doctorFile(rig, { status: 'waiting', next: undefined });
         }),
         say('Message written.'),
      ];
      scriptSideTrip(rig, [asks(rig), writesMessage]);
      const sessionId = await openChat(rig);
      await sendPrompt(rig, sessionId, 'as Enforcer go');

      await sendPrompt(rig, sessionId, '@send to=PromptEngineer', cx);

      expect(rig.commands).toEqual([...TO_RECEIVE, '@send to=PromptEngineer']);
      expect(dataOf(rig, 'loop_stopped').at(-1)).toMatchObject({ reason: 'call_refused' });
      expect(trimmed(cx).at(-1)).toBe(refusedLine('send', 'edit /repo/a.ts', 'denied', '<Profile>'));
      expectOpen(rig, sessionId);
      expect(rig.scripted.alpha.seen).toHaveLength(0);
   });
});
