import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { end, gate, say } from '../../drivers/__tests__/fake-governed-driver.js';
import { useTempDir, writeFile } from '../../drivers/__tests__/catalog-fixtures.js';
import type { GovernanceRule } from '../../governance/types.js';
import { returnPrompt } from '../agent/side-trip.js';
import { HANDOFF_PATH, STATUS_DIR } from '../workflow-command.js';
import { checkStatus } from '../status-check.js';
import {
   type Cx, type LogEntry, type LoopRig, type ScriptStep, type Way, WAYS, act, asks, closesTrip, createCx,
   editReport, eventsOf, handoffTurn as writes, hopsOf, loopRig, loopRoutes as ROUTES, nextLine as next,
   openChat as open, readyFile, runHandoff, runSend, scriptSideTrip, sendPrompt as send, sendTurn,
   startHandoff, stopsOf, suggests, textsIn, unconfirmed, unconfirmedStart, wait,
} from './agent.helpers.js';

const dirOf = useTempDir();

const makeRig = () => loopRig({ routes: ROUTES, dir: dirOf() });

const DENY_EDITS: GovernanceRule[] = [{ kind: 'edit', action: 'deny' }];

/** A chat whose governance denies every edit. */
const denying = () => loopRig({ routes: ROUTES, dir: dirOf(), rules: DENY_EDITS });

/** The data of every log entry of one event, in order. */
const dataOf = (rig: LoopRig, event: string) => eventsOf(rig.logger, event).map(entry => entry.data);

/** What the client was sent as text, one entry per update, without the padding. */
const trimmed = (cx: Cx) => textsIn(cx).map(text => text.trim());

/** The start checks the prompts made. */
const startChecks = (rig: LoopRig) => dataOf(rig, 'status_check').filter(data => 'start' === data.check);

describe('the handoff fixtures', () => {
   const folder = () => join(dirOf(), STATUS_DIR);
   const files  = () => existsSync(folder())
      ? readdirSync(folder()).filter(name => name.endsWith('.json')).sort()
      : [];
   const read   = (name: string) => JSON.parse(readFileSync(join(folder(), name), 'utf8'));

   it('writeComplete writes what a correct handoff writes', () => {
      const rig = makeRig();
      rig.writeComplete('Planner', 'Enforcer');
      expect(files()).toEqual(['Planner-wf-test.json']);
      expect(read('Planner-wf-test.json')).toEqual({
         schema: 1, profile: 'Planner', workflowId: 'wf-test', status: 'complete',
         next: { command: 'handoff', to: 'Enforcer' },
      });
      expect(checkStatus({
         dir: folder(), profile: 'Planner', startedAt: Date.now(), names: rig.profileNames,
         command: 'start', expected: 'Enforcer',
      })).toStrictEqual({ outcome: 'confirmed' });
   });

   it('it replaces the ready file of the same profile', () => {
      const rig = makeRig();
      rig.writeStatus('Planner', 'Enforcer');
      rig.writeComplete('Planner', 'Enforcer');
      expect(files()).toEqual(['Planner-wf-test.json']);
      expect(read('Planner-wf-test.json').status).toBe('complete');
   });

   it('a handoff turn writes the complete file of the chat\'s profile', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      await send(rig, await open(rig), 'as Planner go');
      expect(files()).toEqual(['Planner-wf-test.json']);
      expect(read('Planner-wf-test.json')).toMatchObject({ status: 'complete', next: { to: 'Enforcer' } });
   });

   it('a handoff turn in a chat with no profile writes the handoff file and no status file', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      await send(rig, await open(rig), 'go');
      expect(existsSync(join(dirOf(), HANDOFF_PATH))).toBe(true);
      expect(files()).toEqual([]);
   });

   it('an explicit sender wins over the chat\'s profile', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(writes(rig, 'Enforcer', 'Doctor'));
      await send(rig, await open(rig), 'as Planner go');
      expect(files()).toEqual(['Doctor-wf-test.json']);
   });
});

describe('the automated changeover process: the start check', () => {
   /** A handoff turn for `to` that leaves the status folder as `arrange` says. */
   const handoffWith = (rig: LoopRig, to: string, arrange: (made: LoopRig, dir: string) => void) => [
      act(() => { rig.writeHandoff(to); arrange(rig, dirOf()); }),
      say('Handoff written.'),
   ];

   it('[H] a sent handoff takes the handoff check, then the start check', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(suggests(rig, 'Planner', 'Enforcer'));
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      rig.scripted.beta.script([say('Reviewed.')]);
      const sessionId = await open(rig);

      await send(rig, sessionId, 'as Planner go');

      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer', '@start']);
      expect(dataOf(rig, 'status_check')).toEqual([
         { sessionId, profile: 'Planner', check: 'handoff', outcome: 'confirmed' },
         { sessionId, profile: 'Planner', check: 'start',   outcome: 'confirmed' },
      ]);
      const order = rig.logger.entries.map((entry: LogEntry) => entry.event)
         .filter((event: string) => 'status_check' === event || 'changeover_sent' === event);
      expect(order).toEqual(['status_check', 'changeover_sent', 'status_check', 'changeover_sent']);
   });

   it('[H] a typed handoff takes the start check and no handoff check', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([say('Planner works.')]);
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      rig.scripted.beta.script([say('Reviewed.')]);
      const sessionId = await open(rig);
      await send(rig, sessionId, 'as Planner go');

      await send(rig, sessionId, '@handoff to=Enforcer');

      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer', '@start']);
      expect(dataOf(rig, 'status_check')).toEqual([
         { sessionId, profile: 'Planner', check: 'start', outcome: 'confirmed' },
      ]);
   });

   it.each(unconfirmedStart)('[H] a sent handoff whose status file gives %s does not start', async (
      outcome, arrange,
   ) => {
      const rig = makeRig();
      rig.scripted.alpha.script(suggests(rig, 'Planner', 'Enforcer'));
      rig.scripted.alpha.script(handoffWith(rig, 'Enforcer', arrange));
      const sessionId = await open(rig);

      const response = await send(rig, sessionId, 'as Planner go');

      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer']);
      expect(rig.scripted.beta.seen).toHaveLength(0);
      expect(dataOf(rig, 'status_check').at(-1))
         .toEqual({ sessionId, profile: 'Planner', check: 'start', outcome });
      expect(dataOf(rig, 'loop_stopped'))
         .toEqual([{ sessionId, reason: 'handoff_not_complete', profileHop: 1 }]);
   });

   it.each(unconfirmedStart)('[H] a typed handoff whose status file gives %s does not start', async (
      outcome, arrange,
   ) => {
      const rig = makeRig();
      rig.scripted.alpha.script([say('Planner works.')]);
      rig.scripted.alpha.script(handoffWith(rig, 'Enforcer', arrange));
      const sessionId = await open(rig);
      await send(rig, sessionId, 'as Planner go');

      const response = await send(rig, sessionId, '@handoff to=Enforcer');

      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer']);
      expect(dataOf(rig, 'status_check'))
         .toEqual([{ sessionId, profile: 'Planner', check: 'start', outcome }]);
      expect(dataOf(rig, 'loop_stopped').at(-1))
         .toEqual({ sessionId, reason: 'handoff_not_complete', profileHop: 0 });
   });

   it('[H] the usual failure: the profile wrote the handoff and never finished', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(suggests(rig, 'Planner', 'Enforcer'));
      rig.scripted.alpha.script([act(() => rig.writeHandoff('Enforcer')), say('Handoff written.')]);
      const sessionId = await open(rig);

      await send(rig, sessionId, 'as Planner go');

      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer']);
      expect(dataOf(rig, 'status_check').at(-1)).toMatchObject({ check: 'start', outcome: 'not_ready' });
   });

   it('[H] the session\'s profile picks the file for the start, an alias or not', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(suggests(rig, 'PromptEngineer', 'Enforcer'));
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      rig.scripted.beta.script([say('Reviewed.')]);
      const sessionId = await open(rig);

      await send(rig, sessionId, 'as PE go');

      expect(rig.commands).toEqual(['as PE go', '@handoff to=Enforcer', '@start']);
      expect(dataOf(rig, 'status_check').map(data => [data.profile, data.check, data.outcome])).toEqual([
         ['PromptEngineer', 'handoff', 'confirmed'], ['PromptEngineer', 'start', 'confirmed'],
      ]);
   });

   it('[H] the target is the profile the handoff file names, alias or not', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([say('Planner works.')]);
      rig.scripted.alpha.script(writes(rig, 'dr'));
      rig.scripted.beta.script([say('Diagnosed.')]);
      const sessionId = await open(rig);
      await send(rig, sessionId, 'as Planner go');

      await send(rig, sessionId, '@handoff');

      expect(rig.commands).toEqual(['as Planner go', '@handoff', '@start']);
      expect(rig.sessionStore.get(sessionId)?.profile).toBe('Doctor');
   });

   it('[H] a status file that names another profile than the handoff file is a mismatch', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([say('Planner works.')]);
      rig.scripted.alpha.script(handoffWith(rig, 'dr', made => { made.writeComplete('Planner', 'Enforcer'); }));
      const sessionId = await open(rig);
      await send(rig, sessionId, 'as Planner go');

      await send(rig, sessionId, '@handoff');

      expect(rig.commands).toEqual(['as Planner go', '@handoff']);
      expect(dataOf(rig, 'status_check').at(-1)).toMatchObject({ check: 'start', outcome: 'mismatch' });
   });

   it('[H] the file decides the target, not the typed text', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([say('Planner works.')]);
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      rig.scripted.beta.script([say('Reviewed.')]);
      const sessionId = await open(rig);
      await send(rig, sessionId, 'as Planner go');

      await send(rig, sessionId, '@handoff to=Planner');

      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Planner', '@start']);
      expect(rig.scripted.beta.seen).toHaveLength(1);
   });

   it('[H] a status file that names the typed profile, not the file\'s, is a mismatch', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([say('Planner works.')]);
      rig.scripted.alpha.script(
         handoffWith(rig, 'Enforcer', made => { made.writeComplete('Planner', 'Planner'); }),
      );
      const sessionId = await open(rig);
      await send(rig, sessionId, 'as Planner go');

      await send(rig, sessionId, '@handoff to=Planner');

      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Planner']);
      expect(dataOf(rig, 'status_check').at(-1)).toMatchObject({ check: 'start', outcome: 'mismatch' });
   });

   it('[H] a turn that ends abnormally after a correct handoff makes no start check', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(suggests(rig, 'Planner', 'Enforcer'));
      rig.scripted.alpha.script([...writes(rig, 'Enforcer'), end('refused')]);

      await send(rig, await open(rig), 'as Planner go');

      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer']);
      expect(dataOf(rig, 'status_check').map(data => data.check)).toEqual(['handoff']);
   });

   it('[H] the handoff file is checked before the status', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(suggests(rig, 'Planner', 'Enforcer'));
      rig.scripted.alpha.script([say('Done.')]);

      await send(rig, await open(rig), 'as Planner go');

      expect(dataOf(rig, 'loop_stopped')).toMatchObject([{ reason: 'handoff_not_written' }]);
      expect(dataOf(rig, 'status_check').map(data => data.check)).toEqual(['handoff']);
   });

   it('[H] a handoff file that names an unknown profile is refused before the status', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(suggests(rig, 'Planner', 'Enforcer'));
      rig.scripted.alpha.script(writes(rig, 'Nobody'));

      await send(rig, await open(rig), 'as Planner go');

      expect(dataOf(rig, 'loop_stopped')).toMatchObject([{ reason: 'unknown_profile', word: 'Nobody' }]);
      expect(dataOf(rig, 'status_check').map(data => data.check)).toEqual(['handoff']);
   });

   it('[H] a handoff file that names another profile than the one sent is refused', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(suggests(rig, 'Planner', 'Enforcer'));
      rig.scripted.alpha.script(writes(rig, 'Architect'));

      await send(rig, await open(rig), 'as Planner go');

      expect(dataOf(rig, 'loop_stopped')).toMatchObject([{ reason: 'handoff_not_written' }]);
      expect(dataOf(rig, 'status_check').map(data => data.check)).toEqual(['handoff']);
   });

   it('[H] a typed handoff in a chat with no profile stops and reads no status file', async () => {
      const rig = makeRig();
      rig.writeComplete('Planner', 'Enforcer');
      rig.writeComplete('Enforcer', 'Enforcer');
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      const sessionId = await open(rig);

      const response = await send(rig, sessionId, '@handoff to=Enforcer');

      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(rig.commands).toEqual(['@handoff to=Enforcer']);
      expect(eventsOf(rig.logger, 'status_check')).toEqual([]);
      expect(eventsOf(rig.logger, 'status_read_failed')).toEqual([]);
      expect(dataOf(rig, 'loop_stopped')).toEqual([{ sessionId, reason: 'no_profile', profileHop: 0 }]);
   });

   it('[H] an unreadable status folder changes nothing for a chat with no profile', async () => {
      const rig = makeRig();
      writeFile(join(dirOf(), STATUS_DIR), 'not a folder');
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      const sessionId = await open(rig);

      await send(rig, sessionId, '@handoff to=Enforcer');

      expect(eventsOf(rig.logger, 'status_read_failed')).toEqual([]);
      expect(dataOf(rig, 'loop_stopped')).toEqual([{ sessionId, reason: 'no_profile', profileHop: 0 }]);
   });

   it('[H] with no profile and no handoff file, the handoff file is what stops it', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([say('Done.')]);

      await send(rig, await open(rig), '@handoff to=Enforcer');

      expect(dataOf(rig, 'loop_stopped')).toMatchObject([{ reason: 'handoff_not_written' }]);
   });

   it('[H] the same chat works once it has a profile', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      rig.scripted.alpha.script([say('Planner works.')]);
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      rig.scripted.beta.script([say('Reviewed.')]);
      const sessionId = await open(rig);
      await send(rig, sessionId, '@handoff to=Enforcer');

      await send(rig, sessionId, 'as Planner go');
      await send(rig, sessionId, '@handoff to=Enforcer');

      expect(rig.commands)
         .toEqual(['@handoff to=Enforcer', 'as Planner go', '@handoff to=Enforcer', '@start']);
   });

   it('[H] the command the stop line names runs the gate again, and the service never retries', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([say('Planner works.')]);
      rig.scripted.alpha.script([act(() => rig.writeHandoff('Enforcer')), say('Handoff written.')]);
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      rig.scripted.beta.script([say('Reviewed.')]);
      const sessionId = await open(rig);
      await send(rig, sessionId, 'as Planner go');
      await send(rig, sessionId, '@handoff to=Enforcer');
      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer']);

      await send(rig, sessionId, '@handoff to=Enforcer');

      expect(rig.commands.slice(2)).toEqual(['@handoff to=Enforcer', '@start']);
      expect(dataOf(rig, 'status_check').map(data => data.outcome)).toEqual(['missing', 'confirmed']);
   });
});

describe('the automated changeover process: the order of the checks', () => {
   // the way it comes, how the turn leaves the handoff file
   const FILE_WRONG: Array<[Way, string, (rig: LoopRig) => void]> = [
      ['sent',  'nothing written', () => {}],
      ['sent',  'a file older than the turn', rig => { rig.writeHandoff('Enforcer', -60_000); }],
      ['sent',  'a file for another profile', rig => { rig.writeHandoff('Architect'); }],
      ['typed', 'nothing written', () => {}],
      ['typed', 'a file older than the turn', rig => { rig.writeHandoff('Enforcer', -60_000); }],
   ];

   it.each(FILE_WRONG)('[H] a %s handoff with %s stops on the file, though the status is not complete', async (
      way, _label, arrange,
   ) => {
      const rig = makeRig();
      const turn = [act(() => { arrange(rig); rig.writeStatus('Planner', 'Enforcer'); }), say('Done.')];

      await runHandoff(rig, way, turn);

      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'handoff_not_written' }]);
      expect(startChecks(rig)).toEqual([]);
   });

   it('[H] a typed handoff whose file names an unknown profile stops, with no start check', async () => {
      const rig = makeRig();
      const turn = [
         act(() => { rig.writeHandoff('Nobody'); rig.writeComplete('Planner', 'Enforcer'); }),
         say('Done.'),
      ];

      await runHandoff(rig, 'typed', turn);

      expect(stopsOf(rig, 'typed')).toMatchObject([{ reason: 'unknown_profile', word: 'Nobody' }]);
      expect(startChecks(rig)).toEqual([]);
   });

   it.each(WAYS)('[H] a %s handoff turn cancelled after it wrote everything makes no start check', async way => {
      const rig = makeRig();
      const started = await startHandoff(rig, way, [...writes(rig, 'Enforcer'), wait('w')]);
      await rig.scripted.alpha.reached('w');

      await rig.agent.cancel({ sessionId: started.sessionId });
      await started.turn;

      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'cancelled' }]);
      expect(startChecks(rig)).toEqual([]);
   });

   it.each(WAYS)('[H] a %s handoff turn whose text cannot be delivered makes no start check', async way => {
      const rig = makeRig();
      const cx  = createCx();
      cx.failNotify('sent' === way ? 2 : 0);

      await runHandoff(rig, way, writes(rig, 'Enforcer'), cx);

      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'failed' }]);
      expect(startChecks(rig)).toEqual([]);
   });

   it('[H] a typed handoff turn that ends with a refusal makes no start check', async () => {
      const rig = makeRig();

      await runHandoff(rig, 'typed', [...writes(rig, 'Enforcer'), end('refused')]);

      expect(stopsOf(rig, 'typed')).toMatchObject([{ reason: 'abnormal_end' }]);
      expect(startChecks(rig)).toEqual([]);
   });

   it('[H] a typed handoff inside a side trip stops without a start check', async () => {
      const rig = makeRig();
      const writesFile = [act(() => rig.writeHandoff('PromptEngineer')), say('Handoff written.')];
      scriptSideTrip(rig, [asks(rig), writesFile]);
      const sessionId = await open(rig);
      await send(rig, sessionId, 'as Enforcer go');

      await send(rig, sessionId, '@handoff to=PromptEngineer');

      expect(dataOf(rig, 'loop_stopped').at(-1)).toMatchObject({ reason: 'handoff_in_trip' });
      expect(startChecks(rig)).toEqual([]);
   });

   it.each(WAYS)('[H] a %s send takes no start check: the receive goes out', async way => {
      const rig = makeRig();
      const later = () => {
         rig.scripted.beta.script(closesTrip(rig, 'Doctor', 'Enforcer'), { sessionId: 'doc-1' });
         rig.scripted.beta.script([say('Resumed.')], { sessionId: 'enf-1' });
      };

      await runSend(rig, way, sendTurn(rig, 'Enforcer', 'Doctor'), createCx(), later);

      expect(rig.commands).toEqual(['as Enforcer go', '@send to=Doctor', '@receive', returnPrompt('Doctor')]);
      expect(startChecks(rig)).toEqual([]);
   });

   // how the first typed handoff turn goes wrong
   const FIRST_TRIES: Array<[string, (rig: LoopRig) => ScriptStep[]]> = [
      ['no handoff file', () => [say('Done.')]],
      ['a waiting status file', rig => [
         act(() => {
            rig.writeHandoff('Enforcer');
            readyFile(rig.workDir, 'Planner', 'Enforcer', { status: 'waiting', next: undefined });
         }),
         say('Done.'),
      ]],
      ['an old status file', rig => [
         act(() => { rig.writeHandoff('Enforcer'); rig.writeStatus('Planner', 'Enforcer', -60_000); }),
         say('Done.'),
      ]],
      ['no status file', rig => [act(() => { rig.writeHandoff('Enforcer'); }), say('Done.')]],
      ['a call that was not approved', rig => [gate(editReport), ...writes(rig, 'Enforcer')]],
   ];

   it.each(FIRST_TRIES)('[H] after a stop for %s, the handoff typed again starts once its turn is correct', async (
      _label, first,
   ) => {
      const rig = denying();
      const { alpha, beta } = rig.scripted;
      alpha.script([say('Planner works.')]);
      alpha.script(first(rig));
      alpha.script(writes(rig, 'Enforcer'));
      beta.script([say('Reviewed.')]);
      const sessionId = await open(rig);
      await send(rig, sessionId, 'as Planner go');
      await send(rig, sessionId, '@handoff to=Enforcer');
      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer']);

      await send(rig, sessionId, '@handoff to=Enforcer');

      expect(rig.commands.slice(2)).toEqual(['@handoff to=Enforcer', '@start']);
   });
});

describe.each(WAYS)('the failure path of a %s handoff', way => {
   // how the turn leaves Planner's status, and the outcome the start check gives
   const LEFT: Array<[string, (rig: LoopRig) => void, string]> = [
      ['a fresh waiting file', rig => {
         readyFile(rig.workDir, 'Planner', 'Enforcer', { status: 'waiting', next: undefined });
      }, 'not_ready'],
      ['only the ready file from before the turn', rig => {
         rig.writeStatus('Planner', 'Enforcer', -60_000);
      }, 'stale'],
      ['no status folder', rig => {
         rmSync(join(rig.workDir, STATUS_DIR), { recursive: true, force: true });
      }, 'missing'],
      ['no file of the sender', rig => {
         rmSync(join(rig.workDir, STATUS_DIR), { recursive: true, force: true });
         rig.writeComplete('Enforcer', 'Enforcer');
      }, 'missing'],
   ];

   const notStarted = (outcome: string) =>
      '`@start` was not sent: the Planner status file does not say `complete` for Enforcer '
      + `(${outcome}). Run \`@handoff to=Enforcer\` again.`;

   /** A handoff turn that writes the handoff file, leaves the status as `arrange` says, then says `said`. */
   const turnLeaving = (
      rig: LoopRig, arrange: (made: LoopRig) => void, said: ScriptStep[] = [say('Handoff written.')],
   ): ScriptStep[] => [act(() => { rig.writeHandoff('Enforcer'); arrange(rig); }), ...said];

   it.each(LEFT)('[H] %s: the start is not sent, with one stop and one line', async (
      _label, arrange, outcome,
   ) => {
      const rig = makeRig();
      const cx  = createCx();

      const { sessionId, response } = await runHandoff(rig, way, turnLeaving(rig, arrange), cx);

      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer']);
      expect(rig.scripted.beta.seen).toHaveLength(0);
      expect(dataOf(rig, 'status_check').at(-1))
         .toEqual({ sessionId, profile: 'Planner', check: 'start', outcome });
      expect(stopsOf(rig, way))
         .toEqual([{ sessionId, reason: 'handoff_not_complete', profileHop: hopsOf(way) }]);
      expect(trimmed(cx).slice(-2)).toEqual(['Handoff written.', notStarted(outcome)]);
   });

   it.each(LEFT)('[H] a call that was not approved outranks %s', async (_label, arrange) => {
      const rig = denying();

      await runHandoff(rig, way, [gate(editReport), ...turnLeaving(rig, arrange)]);

      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'call_refused' }]);
      expect(startChecks(rig)).toEqual([]);
   });

   // what the handoff turn says besides the files
   const SAYINGS: Array<[string, ScriptStep[]]> = [
      ['a failure line', [say('Could not write the status. Run `@handoff to=Enforcer` to try again.')]],
      ['nothing', []],
      ['a next line', [say(`Created.\n\n${next('Enforcer')}`)]],
   ];

   describe.each(SAYINGS)('when the profile says %s', (_said, steps) => {
      it.each(LEFT.slice(0, 2))('[H] with %s, the stop and the line are the same', async (
         _label, arrange, outcome,
      ) => {
         const rig = makeRig();
         const cx  = createCx();

         const { sessionId } = await runHandoff(rig, way, turnLeaving(rig, arrange, steps), cx);

         expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer']);
         expect(stopsOf(rig, way))
            .toEqual([{ sessionId, reason: 'handoff_not_complete', profileHop: hopsOf(way) }]);
         expect(trimmed(cx).at(-1)).toBe(notStarted(outcome));
      });
   });

   // how the workflow log is left, and whether it is as the test left it
   const LOG_TEXT = '{"type":"event","eventType":"profile_activated"}\n';
   const LOGS: Array<[string, (file: string) => void, (file: string) => boolean]> = [
      ['no log', () => {}, file => !existsSync(file)],
      ['a log with no handoff line',
         file => { writeFile(file, LOG_TEXT); },
         file => LOG_TEXT === readFileSync(file, 'utf8')],
      ['a folder in its place',
         file => { mkdirSync(file, { recursive: true }); },
         file => statSync(file).isDirectory()],
   ];

   it.each(LOGS)('[H] with %s, the start goes out and the service leaves the log as it is', async (
      _label, arrange, untouched,
   ) => {
      const rig  = makeRig();
      const cx   = createCx();
      const file = join(rig.workDir, '.amazonq', 'workflow.log');
      arrange(file);

      await runHandoff(rig, way, writes(rig, 'Enforcer'), cx);

      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer', '@start']);
      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'no_suggestion' }]);
      expect(untouched(file)).toBe(true);
      expect(JSON.stringify(rig.logger.entries) + textsIn(cx).join(''))
         .not.toMatch(/workflow[. ]log/i);
   });
});

describe('the automated changeover process: the status file confirms completion', () => {
   it('continues only with a fresh ready file, hop after hop', async () => {
      const rig = makeRig();
      const { alpha, beta } = rig.scripted;
      alpha.script(suggests(rig, 'Planner', 'Enforcer'));
      alpha.script(writes(rig, 'Enforcer'));
      beta.script(suggests(rig, 'Enforcer', 'Architect'));
      beta.script(writes(rig, 'Architect'));
      alpha.script([say('Built.')]);

      const response = await send(rig, await open(rig), 'as Planner go');

      expect(rig.commands).toEqual([
         'as Planner go', '@handoff to=Enforcer', '@start', '@handoff to=Architect', '@start',
      ]);
      expect(response).toEqual({ stopReason: 'end_turn' });
   });

   it('[H] a profile that is waiting is not handed off', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([
         act(() => readyFile(dirOf(), 'Planner', 'Enforcer', { status: 'waiting', next: undefined })),
         say('After you send me the answer, run `@handoff to=Enforcer`.\n\n'
            + '**Next**: after you send me X, run `@handoff to=Enforcer`'),
      ]);

      const response = await send(rig, await open(rig), 'as Planner go');

      expect(rig.commands).toEqual(['as Planner go']);
      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(rig.scripted.beta.seen).toHaveLength(0);
   });

   it.each(unconfirmed)('[H] a status file that gives %s stops the loop', async (outcome, arrange) => {
      const rig = makeRig();
      rig.scripted.alpha.script([act(() => arrange(rig, dirOf())), say(next('Enforcer'))]);
      const sessionId = await open(rig);

      const response = await send(rig, sessionId, 'as Planner go');

      expect(rig.commands).toEqual(['as Planner go']);
      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(rig.scripted.beta.seen).toHaveLength(0);
      expect(dataOf(rig, 'status_check')).toEqual([{ sessionId, profile: 'Planner', check: 'handoff', outcome }]);
   });

   it.each(unconfirmed)('a stop for %s shows the suggestion, then one line naming the command', async (
      outcome, arrange,
   ) => {
      const rig = makeRig();
      const cx  = createCx();
      rig.scripted.alpha.script([act(() => arrange(rig, dirOf())), say(next('Enforcer'))]);

      await send(rig, await open(rig), 'as Planner go', cx);

      expect(trimmed(cx)).toEqual([
         next('Enforcer'),
         '`@handoff to=Enforcer` was not sent: the Planner status file does not say `ready` for it '
            + `(${outcome}). Type \`@handoff to=Enforcer\` to go on.`,
      ]);
   });

   it('a stop on a later hop shows only the lines of the hops that ran', async () => {
      const rig = makeRig();
      const cx  = createCx();
      const { alpha, beta } = rig.scripted;
      alpha.script(suggests(rig, 'Planner', 'Enforcer'));
      alpha.script(writes(rig, 'Enforcer'));
      beta.script([act(() => rig.writeStatus('Enforcer', 'Architect', -60_000)), say(next('Architect'))]);

      await send(rig, await open(rig), 'as Planner go', cx);

      expect(trimmed(cx)).toEqual([
         next('Enforcer'), 'Changeover: sending `@handoff to=Enforcer`', 'Handoff written.',
         'Changeover: sending `@start`', next('Architect'),
         '`@handoff to=Architect` was not sent: the Enforcer status file does not say `ready` for it '
            + '(stale). Type `@handoff to=Architect` to go on.',
      ]);
      expect(dataOf(rig, 'status_check').map(data => data.outcome))
         .toEqual(['confirmed', 'confirmed', 'stale']);
   });

   it('[H] the session\'s profile picks the file, an alias or not', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(suggests(rig, 'PromptEngineer', 'Enforcer'));
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      rig.scripted.beta.script([say('Reviewed.')]);

      await send(rig, await open(rig), 'as PE go');

      expect(rig.commands).toEqual(['as PE go', '@handoff to=Enforcer', '@start']);
   });

   it('[H] the file of another profile does not confirm', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(suggests(rig, 'Enforcer', 'Enforcer'));

      await send(rig, await open(rig), 'as PE go');

      expect(rig.commands).toEqual(['as PE go']);
   });

   it('[H] the file of a previous profile never confirms the next hop', async () => {
      const rig = makeRig();
      const { alpha, beta } = rig.scripted;
      alpha.script(suggests(rig, 'PromptEngineer', 'Enforcer'));
      alpha.script(writes(rig, 'Enforcer'));
      beta.script([say(next('Architect'))]);

      await send(rig, await open(rig), 'as PE go');

      expect(rig.commands).toEqual(['as PE go', '@handoff to=Enforcer', '@start']);
      expect(dataOf(rig, 'status_check').map(data => data.outcome))
         .toEqual(['confirmed', 'confirmed', 'missing']);
   });

   it('[H] a session with no profile stops and reads nothing', async () => {
      const rig = makeRig();
      rig.writeStatus('Planner', 'Enforcer');
      rig.writeStatus('Enforcer', 'Planner');
      rig.scripted.alpha.script([say(next('Enforcer'))]);
      const sessionId = await open(rig);

      await send(rig, sessionId, 'go');

      expect(rig.commands).toEqual(['go']);
      expect(dataOf(rig, 'status_check')).toEqual([{ sessionId, check: 'handoff', outcome: 'missing' }]);
   });

   it('[H] a follow-up turn needs a new write', async () => {
      const rig = makeRig();
      const { alpha, beta } = rig.scripted;
      alpha.script([act(() => rig.writeStatus('Planner', 'Enforcer', -60_000)), say('Planner is done.')]);
      alpha.script([say(next('Enforcer'))]);
      alpha.script(suggests(rig, 'Planner', 'Enforcer'));
      alpha.script(writes(rig, 'Enforcer'));
      beta.script([say('Reviewed.')]);
      const sessionId = await open(rig);

      await send(rig, sessionId, 'as Planner go');
      await send(rig, sessionId, 'what comes next?');
      expect(rig.commands).toEqual(['as Planner go', 'what comes next?']);

      await send(rig, sessionId, 'and now?');
      expect(rig.commands.slice(2)).toEqual(['and now?', '@handoff to=Enforcer', '@start']);
      expect(dataOf(rig, 'status_check').map(data => data.outcome))
         .toEqual(['stale', 'confirmed', 'confirmed']);
   });

   it('[H] a hop to the same profile needs a new write', async () => {
      const rig = makeRig();
      const { alpha } = rig.scripted;
      alpha.script(suggests(rig, 'Planner', 'Planner'));
      alpha.script([
         act(() => {
            rig.writeHandoff('Planner');
            rig.writeComplete('Planner', 'Planner');
         }),
         say('Handoff written.'),
      ]);
      alpha.script([say(next('Enforcer'))]);

      await send(rig, await open(rig), 'as Planner go');

      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Planner', '@start']);
      expect(dataOf(rig, 'status_check').map(data => data.outcome))
         .toEqual(['confirmed', 'confirmed', 'not_ready']);
   });

   it('[H] after a handoff turn the start check runs, and the turn\'s text is not read', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script(suggests(rig, 'Planner', 'Enforcer'));
      rig.scripted.alpha.script([
         act(() => {
            rig.writeHandoff('Enforcer');
            readyFile(dirOf(), 'Planner', 'Enforcer', { status: 'complete' });
         }),
         say('Created.\n\n**Next**: Open a new tab and run `@start` (or `@handoff to=Doctor`)'),
      ]);
      rig.scripted.beta.script([say('Reviewed.')]);
      const sessionId = await open(rig);

      await send(rig, sessionId, 'as Planner go');

      expect(rig.commands).toEqual(['as Planner go', '@handoff to=Enforcer', '@start']);
      expect(dataOf(rig, 'status_check')).toEqual([
         { sessionId, profile: 'Planner', check: 'handoff', outcome: 'confirmed' },
         { sessionId, profile: 'Planner', check: 'start',   outcome: 'confirmed' },
      ]);
   });

   it('[H] a typed handoff checks the file of the chat\'s profile, an alias or not', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([say('PE works.')]);
      rig.scripted.alpha.script(writes(rig, 'Enforcer'));
      rig.scripted.beta.script([say('Reviewed.')]);
      const sessionId = await open(rig);
      await send(rig, sessionId, 'as PE go');

      await send(rig, sessionId, '@handoff to=Enforcer');

      expect(rig.commands).toEqual(['as PE go', '@handoff to=Enforcer', '@start']);
      expect(dataOf(rig, 'status_check')).toEqual([
         { sessionId, profile: 'PromptEngineer', check: 'start', outcome: 'confirmed' },
      ]);
   });

   // how the turn ends, the stop reason the loop gives
   const BEFORE_THE_CHECK: Array<[string, string, (rig: LoopRig, id: string) => Promise<unknown>]> = [
      ['two suggestions', 'several_suggestions', async (rig, id) => {
         rig.scripted.alpha.script([say('Done.\n\n**Next**: `@handoff to=Planner` or `@handoff to=Enforcer`')]);
         await send(rig, id, 'as Planner go');
      }],
      ['no target', 'no_target', async (rig, id) => {
         rig.scripted.alpha.script([say('Done.\n\n**Next**: Run `@handoff`')]);
         await send(rig, id, 'as Planner go');
      }],
      ['an unknown profile', 'unknown_profile', async (rig, id) => {
         rig.scripted.alpha.script([say('Done.\n\n**Next**: Run `@handoff to=Nobody`')]);
         await send(rig, id, 'as Planner go');
      }],
      ['no completion line', 'no_suggestion', async (rig, id) => {
         rig.scripted.alpha.script([say('Done.')]);
         await send(rig, id, 'as Planner go');
      }],
      ['a cancel', 'cancelled', async (rig, id) => {
         rig.scripted.alpha.script([wait('w'), say(next('Enforcer'))]);
         const turn = send(rig, id, 'as Planner go');
         await rig.scripted.alpha.reached('w');
         await rig.agent.cancel({ sessionId: id });
         await turn;
      }],
      ['an abnormal end', 'abnormal_end', async (rig, id) => {
         rig.scripted.alpha.script([say(next('Enforcer')), end('refused')]);
         await send(rig, id, 'as Planner go');
      }],
      ['a failed delivery', 'failed', async (rig, id) => {
         const cx = createCx();
         cx.failNotify(0);
         rig.scripted.alpha.script([say(next('Enforcer'))]);
         await send(rig, id, 'as Planner go', cx);
      }],
   ];

   it.each(BEFORE_THE_CHECK)('[H] %s stops the loop without a check', async (_label, reason, run) => {
      const rig = makeRig();
      rig.writeStatus('Planner', 'Enforcer');

      await run(rig, await open(rig));

      expect(eventsOf(rig.logger, 'status_check')).toEqual([]);
      expect(eventsOf(rig.logger, 'status_read_failed')).toEqual([]);
      expect(dataOf(rig, 'loop_stopped')).toMatchObject([{ reason }]);
   });

   it('[H] a status folder that cannot be read ends as a stop, not a throw', async () => {
      const rig = makeRig();
      writeFile(join(dirOf(), STATUS_DIR), 'not a folder');
      rig.scripted.alpha.script([say(next('Enforcer'))]);
      const sessionId = await open(rig);

      const response = await send(rig, sessionId, 'as Planner go');

      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(dataOf(rig, 'loop_stopped')).toHaveLength(1);
      rig.scripted.alpha.script([say('Back.')]);
      await expect(send(rig, sessionId, 'again')).resolves.toEqual({ stopReason: 'end_turn' });
   });

   // whether Planner's file is written, the commands sent
   const TYPED_START: Array<[boolean, string[]]> = [
      [true,  ['@start', '@handoff to=Enforcer', '@start']],
      [false, ['@start']],
   ];

   it.each(TYPED_START)('a typed start joins the check: the file written is %s', async (written, commands) => {
      const rig = makeRig();
      const { alpha, beta } = rig.scripted;
      rig.writeHandoff('Planner');
      alpha.script([
         ...(written ? [act(() => rig.writeStatus('Planner', 'Enforcer'))] : []),
         say(`Planner starts.\n\n${next('Enforcer')}`),
      ]);
      alpha.script(writes(rig, 'Enforcer'));
      beta.script([say('Reviewed.')]);

      await send(rig, await open(rig), '@start');

      expect(rig.commands).toEqual(commands);
   });
});
