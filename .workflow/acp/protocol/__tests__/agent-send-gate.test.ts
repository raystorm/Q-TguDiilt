import { describe, it, expect } from 'vitest';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gate, say } from '../../drivers/__tests__/fake-governed-driver.js';
import { useTempDir, writeFile } from '../../drivers/__tests__/catalog-fixtures.js';
import type { GovernanceRule } from '../../governance/types.js';
import { stopLine } from '../agent/loop-stops.js';
import { returnPrompt } from '../agent/side-trip.js';
import { STATUS_DIR } from '../workflow-command.js';
import {
   type Cx, type LogEntry, type LoopRig, type ScriptStep, WAYS, act, asks, closesTrip, createCx, doctorFile,
   editReport,
   eventsOf, expectOpen, hopsOf, loopRig, loopRoutes, notComplete, openChat, runSend, scriptSideTrip,
   sendPrompt, sendTurn, sentFile, stopsOf, textsIn, unconfirmedReceive, waitingFile,
} from './agent.helpers.js';

const dirOf = useTempDir();

const makeRig = (rules: GovernanceRule[] = []) => loopRig({ routes: loopRoutes, dir: dirOf(), rules });

/** The data of every log entry of one event, in order. */
const dataOf = (rig: LoopRig, event: string) => eventsOf(rig.logger, event).map(entry => entry.data);

/** What the client was sent as text, one entry per update, without the padding. */
const trimmed = (cx: Cx) => textsIn(cx).map(text => text.trim());

/** The receive checks the prompts made. */
const receives = (rig: LoopRig) => dataOf(rig, 'status_check').filter(data => 'receive' === data.check);

const DENY_EDITS: GovernanceRule[] = [{ kind: 'edit', action: 'deny' }];
const STOPPED    = 'Automatic changeover stopped.';
const TO_RECEIVE = ['as Enforcer go', '@send to=Doctor', '@receive'];

/** The turns after a send that goes through: Doctor closes the trip, Enforcer resumes. */
const finishTrip = (rig: LoopRig) => () => {
   rig.scripted.beta.script(closesTrip(rig, 'Doctor', 'Enforcer'), { sessionId: 'doc-1' });
   rig.scripted.beta.script([say('Resumed.')], { sessionId: 'enf-1' });
};

/** The send turn: the message file for Doctor, then the status files as `arrange` leaves them. */
const turnWith = (rig: LoopRig, arrange: (rig: LoopRig, dir: string) => void, text = 'Message written.') => [
   act(() => { rig.writeMessage('Doctor'); arrange(rig, dirOf()); }),
   say(text),
];

/** A typed send, from a chat that opens as Enforcer or, with no profile, on alpha. */
async function typed(rig: LoopRig, profiled: boolean, turn: ScriptStep[], cx: Cx = createCx())
{
   if (profiled) { return (await runSend(rig, 'typed', turn, cx)).sessionId; }
   rig.scripted.alpha.script(turn);
   const sessionId = await openChat(rig);
   await sendPrompt(rig, sessionId, '@send to=Doctor', cx);
   return sessionId;
}

describe.each(WAYS)('a %s send whose status file says sent', way => {
   it('[H] goes through: the receive runs in a fresh session and the trip returns', async () => {
      const rig = makeRig();

      const { sessionId, response } = await runSend(
         rig, way, sendTurn(rig, 'Enforcer', 'Doctor'), createCx(), finishTrip(rig),
      );

      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(rig.commands).toEqual([...TO_RECEIVE, returnPrompt('Doctor')]);
      expect(rig.scripted.beta.seen[2].options.sessionId).toBeUndefined();
      expect(rig.scripted.beta.released).toEqual(['doc-1']);
      expect(stopsOf(rig, way)).toEqual([{ sessionId, reason: 'no_suggestion', profileHop: 2 }]);
   });

   it('[H] the check is logged by name with no content, before its command', async () => {
      const rig = makeRig();

      const { sessionId } = await runSend(
         rig, way, sendTurn(rig, 'Enforcer', 'Doctor'), createCx(), finishTrip(rig),
      );

      expect(receives(rig)).toEqual([{ sessionId, profile: 'Enforcer', check: 'receive', outcome: 'confirmed' }]);
      expect(dataOf(rig, 'status_check').map(data => [data.check, data.profile, data.outcome])).toEqual(
         'sent' === way
            ? [
            ['send', 'Enforcer', 'confirmed'], ['receive', 'Enforcer', 'confirmed'],
            ['end', 'Doctor', 'confirmed'],
         ]
            : [['receive', 'Enforcer', 'confirmed'], ['end', 'Doctor', 'confirmed']],
      );
      const order = rig.logger.entries.map((entry: LogEntry) => entry.event)
         .filter((event: string) => 'status_check' === event || 'changeover_sent' === event);
      expect(order).toEqual(
         Array('sent' === way ? 3 : 2).fill(['status_check', 'changeover_sent']).flat(),
      );
   });

   // what the message file names, what the sent file names, whether the receive goes out
   const NAMES: Array<[string, string, boolean]> = [
      ['Dr', 'Doctor', true], ['Doctor', 'Dr', true], ['Dr', 'Planner', false],
   ];

   it.each(NAMES)('[H] a message for "%s" and a sent file for "%s": the receive goes out is %s', async (
      message, named, goes,
   ) => {
      const rig  = makeRig();
      const turn = [act(() => { rig.writeMessage(message); sentFile(dirOf(), 'Enforcer', named); }), say('Done.')];

      await runSend(rig, way, turn, createCx(), goes ? finishTrip(rig) : undefined);

      expect(rig.commands.includes('@receive')).toBe(goes);
      expect(stopsOf(rig, way).at(-1)).toMatchObject({ reason: goes ? 'no_suggestion' : 'send_not_complete' });
   });

   it('[H] the text of the turn never decides: a success line over a waiting file stops', async () => {
      const rig  = makeRig();
      const turn = turnWith(rig, (_rig, dir) => {
         waitingFile(dir);
      }, 'Open new tab and run `@receive`');

      await runSend(rig, way, turn);

      expect(rig.commands).toEqual(['as Enforcer go', '@send to=Doctor']);
      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'send_not_complete' }]);
   });

   it('[H] the text of the turn never decides: a failure line over a sent file goes through', async () => {
      const rig  = makeRig();
      const turn = turnWith(
         rig, rig2 => { rig2.writeSent('Enforcer', 'Doctor'); }, 'Run `@send to=Doctor` to try again.',
      );

      await runSend(rig, way, turn, createCx(), finishTrip(rig));

      expect(rig.commands).toEqual([...TO_RECEIVE, returnPrompt('Doctor')]);
   });

   it('the check only reads: the sender file is the same after the send', async () => {
      const rig   = makeRig();
      const file  = () => join(dirOf(), STATUS_DIR, 'Enforcer-wf-test.json');
      const state = () => [readFileSync(file(), 'utf8'), statSync(file()).mtimeMs];
      let before: unknown;
      const turn = [
         act(() => { rig.writeMessage('Doctor'); rig.writeSent('Enforcer', 'Doctor'); before = state(); }),
         say('Message written.'),
      ];

      await runSend(rig, way, turn, createCx(), finishTrip(rig));

      expect(state()).toEqual(before);
   });
});

describe('a second send in the same chat', () => {
   it('[H] needs a sent file of its own', async () => {
      const rig = makeRig();
      const cx  = createCx();
      scriptSideTrip(rig, [closesTrip(rig, 'Doctor', 'Enforcer')]);
      const sessionId = await openChat(rig);
      await sendPrompt(rig, sessionId, 'as Enforcer go');
      rig.scripted.beta.script(
         turnWith(rig, rig2 => { rig2.writeSent('Enforcer', 'Doctor', -60_000); }), { sessionId: 'enf-1' },
      );

      await sendPrompt(rig, sessionId, '@send to=Doctor', cx);

      expect(rig.commands.at(-1)).toBe('@send to=Doctor');
      expect(trimmed(cx).at(-1)).toBe(notComplete('stale'));
      rig.scripted.beta.script(sendTurn(rig, 'Enforcer', 'Doctor'), { sessionId: 'enf-1' });
      finishTrip(rig)();

      await sendPrompt(rig, sessionId, '@send to=Doctor');

      expect(rig.commands.slice(-2)).toEqual(['@receive', returnPrompt('Doctor')]);
   });
});

describe.each(WAYS)('a %s send whose status file does not confirm it', way => {
   it.each(unconfirmedReceive)('[H] %s (%s): no receive, one line that names the outcome', async (
      outcome, _how, arrange,
   ) => {
      const rig = makeRig();
      const cx  = createCx();

      const { sessionId, response } = await runSend(rig, way, turnWith(rig, arrange), cx);

      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(rig.commands).toEqual(['as Enforcer go', '@send to=Doctor']);
      expect(receives(rig)).toEqual([{ sessionId, profile: 'Enforcer', check: 'receive', outcome }]);
      expect(stopsOf(rig, way)).toEqual([{ sessionId, reason: 'send_not_complete', profileHop: hopsOf(way) }]);
      expect(trimmed(cx).slice(-2)).toEqual(['Message written.', notComplete(outcome)]);
      expect(trimmed(cx)).not.toContain(STOPPED);
      expect(dataOf(rig, 'changeover_sent').map(data => data.trigger)).toEqual('sent' === way ? ['send'] : []);
   });

   it.each(unconfirmedReceive)('[H] after a stop for %s (%s), the same send typed again goes through', async (
      _outcome, _how, arrange,
   ) => {
      const rig = makeRig();
      const { sessionId } = await runSend(rig, way, turnWith(rig, arrange));
      expect(rig.commands).toEqual(['as Enforcer go', '@send to=Doctor']);
      // the user removes a stray file before typing the send again
      const retry = [
         act(() => {
            rmSync(join(dirOf(), STATUS_DIR, 'Enforcer-wf-b.json'), { force: true });
            rig.writeMessage('Doctor');
            rig.writeSent('Enforcer', 'Doctor');
         }),
         say('Message written.'),
      ];
      rig.scripted.beta.script(retry, { sessionId: 'enf-1' });
      finishTrip(rig)();

      await sendPrompt(rig, sessionId, '@send to=Doctor');

      expect(rig.commands.slice(-2)).toEqual(['@receive', returnPrompt('Doctor')]);
   });

   it('[H] a stop leaves the main thread as it was, and the next prompt goes to the sender', async () => {
      const rig = makeRig();
      const { sessionId } = await runSend(
         rig, way, turnWith(rig, rig2 => { rig2.writeSent('Enforcer', 'Planner'); }),
      );

      const record = rig.sessionStore.get(sessionId);
      expect(record?.parked).toBeUndefined();
      expect(record?.profile).toBe('Enforcer');
      expect(record?.driverSessionId).toBe('enf-1');
      expect(rig.scripted.beta.released).toEqual([]);
      expect(rig.resolver.calls).not.toContain('Doctor');
      rig.scripted.beta.script([say('Still here.')], { sessionId: 'enf-1' });
      const next = createCx();
      await sendPrompt(rig, sessionId, 'go on', next);
      expect(rig.scripted.beta.seen.at(-1)).toMatchObject({ command: 'go on', options: { sessionId: 'enf-1' } });
      expect(trimmed(next)).toContain('Still here.');
   });

   it('[H] the question of the profile is not a finished send, and the stop logs what it said', async () => {
      const rig  = makeRig();
      const cx   = createCx();
      const turn = turnWith(rig, (_rig, dir) => {
         waitingFile(dir);
      }, 'Which file do you mean?');

      const { sessionId } = await runSend(rig, way, turn, cx);

      expect(trimmed(cx).slice(-2)).toEqual(['Which file do you mean?', notComplete('not_ready')]);
      expect(dataOf(rig, 'changeover_reply')).toEqual([
         { sessionId, reason: 'send_not_complete', excerpt: 'Which file do you mean?' },
      ]);
   });

   it('[H] the line names the target of the message file and holds no path', async () => {
      const rig = makeRig();
      const cx  = createCx();

      await runSend(rig, way, turnWith(rig, () => {}), cx);

      const line = trimmed(cx).at(-1)!;
      expect(line).toContain('Run `@send to=Doctor` again.');
      expect(line).not.toContain('<Profile>');
      expect(line).not.toContain(dirOf());
   });

   it('[H] a status folder that cannot be read is a warning with the code, then a missing check', async () => {
      const rig     = makeRig();
      const arrange = (_rig: LoopRig, dir: string) => {
         rmSync(join(dir, STATUS_DIR), { recursive: true, force: true });
         writeFile(join(dir, STATUS_DIR), 'not a folder');
      };

      const { sessionId } = await runSend(rig, way, turnWith(rig, arrange));

      expect(dataOf(rig, 'status_read_failed')).toEqual([{ sessionId, code: 'ENOTDIR' }]);
      expect(receives(rig)).toMatchObject([{ outcome: 'missing' }]);
      expect(stopsOf(rig, way)).toMatchObject([{ reason: 'send_not_complete' }]);
   });

   const MARKER = 'SECRET-SEND-GATE-TEXT';

   it('[H] nothing read from the file reaches the log or the chat', async () => {
      const rig     = makeRig();
      const cx      = createCx();
      const arrange = (_rig: LoopRig, dir: string) => {
         sentFile(dir, 'Enforcer', 'Doctor', {
            workflowId: MARKER, note: MARKER, next: { command: 'send', to: MARKER },
         });
      };

      await runSend(rig, way, turnWith(rig, arrange), cx);

      const seen = JSON.stringify(rig.logger.entries) + textsIn(cx).join('');
      expect(receives(rig)).toMatchObject([{ outcome: 'mismatch' }]);
      for (const text of [MARKER, dirOf()]) { expect(seen).not.toContain(text); }
   });
});

describe('a typed send in a chat with no profile', () => {
   const own = stopLine('no_profile', undefined, true, { target: 'Doctor', turn: 'send' });

   it('[H] stops with its own line, before any status is read', async () => {
      const rig = makeRig();
      const cx  = createCx();
      const turn = turnWith(rig, rig2 => { rig2.writeSent('Enforcer', 'Doctor'); });

      const sessionId = await typed(rig, false, turn, cx);

      const record = rig.sessionStore.get(sessionId);
      expect(rig.commands).toEqual(['@send to=Doctor']);
      expect(dataOf(rig, 'loop_stopped')).toEqual([{ sessionId, reason: 'no_profile', profileHop: 0 }]);
      expect(trimmed(cx).slice(-2)).toEqual(['Message written.', own]);
      expect(own).not.toContain('@start');
      expect(own).not.toContain('@handoff');
      expect(dataOf(rig, 'status_check')).toEqual([]);
      expect(dataOf(rig, 'status_read_failed')).toEqual([]);
      expect(dataOf(rig, 'changeover_reply')).toEqual([]);
      expect(record?.profile).toBeUndefined();
      expect(record?.parked).toBeUndefined();
      expect(rig.scripted.beta.seen).toHaveLength(0);
   });

   // label, how the status folder is left
   const FOLDERS: Array<[string, (rig: LoopRig, dir: string) => void]> = [
      ['a status folder that is a file', (_rig, dir) => { writeFile(join(dir, STATUS_DIR), 'not a folder'); }],
      ['a fresh sent file of every profile', (_rig, dir) => {
         for (const name of ['Enforcer', 'Planner', 'Doctor']) { sentFile(dir, name, 'Doctor'); }
      }],
   ];

   it.each(FOLDERS)('[H] reads nothing, whatever the folder holds: %s', async (_label, arrange) => {
      const rig = makeRig();

      await typed(rig, false, turnWith(rig, arrange));

      expect(dataOf(rig, 'loop_stopped')).toMatchObject([{ reason: 'no_profile' }]);
      expect(dataOf(rig, 'status_check')).toEqual([]);
      expect(dataOf(rig, 'status_read_failed')).toEqual([]);
   });

   it('[H] the chat takes a profile, and the same send then goes through', async () => {
      const rig = makeRig();
      const sessionId = await typed(
         rig, false, turnWith(rig, rig2 => { rig2.writeSent('Enforcer', 'Doctor'); }),
      );
      expect(rig.commands).toEqual(['@send to=Doctor']);
      rig.scripted.beta.script([say('Ready.')], { sessionId: 'enf-1' });
      await sendPrompt(rig, sessionId, 'as Enforcer go');
      rig.scripted.beta.script(sendTurn(rig, 'Enforcer', 'Doctor'), { sessionId: 'enf-1' });
      finishTrip(rig)();

      await sendPrompt(rig, sessionId, '@send to=Doctor');

      expect(rig.commands.slice(-2)).toEqual(['@receive', returnPrompt('Doctor')]);
   });
});

// label, a call is refused, how the turn leaves the files, the chat has a profile, the stop
type GateRow = [string, boolean, (rig: LoopRig) => void, boolean, string];
const sent = (rig: LoopRig) => { rig.writeSent('Enforcer', 'Doctor'); };
const GATE: GateRow[] = [
   ['a refused call, and no message', true, () => {}, false, 'call_refused'],
   ['a refused call, a message and a sent file', true, rig => { rig.writeMessage('Doctor'); sent(rig); }, true,
      'call_refused'],
   ['a refused call, a message and no profile', true, rig => { rig.writeMessage('Doctor'); }, false,
      'call_refused'],
   ['no message and no profile', false, () => {}, false, 'message_not_written'],
   ['an old message and a sent file', false, rig => { rig.writeMessage('Doctor', -60_000); sent(rig); }, true,
      'message_not_written'],
   // a typed send follows the file: a message for Planner is a message for Planner, and the sent file for
   // Doctor then does not confirm it
   ['a message for Planner and a sent file for Doctor', false,
      rig => { rig.writeMessage('Planner'); sent(rig); }, true, 'send_not_complete'],
   ['a message for nobody and no profile', false, rig => { rig.writeMessage('Nobody'); }, false,
      'unknown_profile'],
   ['a message for nobody and a sent file', false, rig => { rig.writeMessage('Nobody'); sent(rig); }, true,
      'unknown_profile'],
   ['a message and no profile', false, rig => { rig.writeMessage('Doctor'); }, false, 'no_profile'],
   ['a message and a waiting file', false, rig => {
      rig.writeMessage('Doctor');
      waitingFile(rig.workDir);
   }, true, 'send_not_complete'],
];

describe('the order of the checks before the receive', () => {
   it.each(GATE)('[H] a typed send with %s: the first check that fails decides', async (
      _label, refused, arrange, profiled, reason,
   ) => {
      const rig  = makeRig(refused ? DENY_EDITS : []);
      const turn = [...(refused ? [gate(editReport)] : []), act(() => arrange(rig)), say('Done.')];

      await typed(rig, profiled, turn);

      expect(dataOf(rig, 'loop_stopped').at(-1)).toMatchObject({ reason });
      expect(rig.commands).not.toContain('@receive');
      expect(receives(rig)).toHaveLength('send_not_complete' === reason ? 1 : 0);
      expect(dataOf(rig, 'status_read_failed')).toEqual([]);
   });

   it('[H] a prompt that holds a handoff and a send keeps its own stop, with a sent file in place', async () => {
      const rig = makeRig();
      rig.scripted.beta.script([say('Ready.')], { sessionId: 'enf-1' });
      const sessionId = await openChat(rig);
      await sendPrompt(rig, sessionId, 'as Enforcer go');
      rig.scripted.beta.script([
         act(() => {
            rig.writeHandoff('Planner');
            rig.writeMessage('Doctor');
            rig.writeSent('Enforcer', 'Doctor');
         }),
         say('Both written.'),
      ], { sessionId: 'enf-1' });

      await sendPrompt(rig, sessionId, '@handoff to=Planner @send to=Doctor');

      expect(dataOf(rig, 'loop_stopped').at(-1)).toMatchObject({ reason: 'several_suggestions' });
      expect(receives(rig)).toEqual([]);
   });

   it('[H] a handoff typed inside a trip keeps its own stop, with a sent file in place', async () => {
      const rig = makeRig();
      const cx  = createCx();
      const writes = [
         act(() => { rig.writeHandoff('PromptEngineer'); rig.writeSent('Doctor', 'PromptEngineer'); }),
         say('Handoff written.'),
      ];
      scriptSideTrip(rig, [asks(rig), writes]);
      const sessionId = await openChat(rig);
      await sendPrompt(rig, sessionId, 'as Enforcer go');
      const before = receives(rig).length;

      await sendPrompt(rig, sessionId, '@handoff to=PromptEngineer', cx);

      expect(dataOf(rig, 'loop_stopped').at(-1)).toMatchObject({ reason: 'handoff_in_trip' });
      expect(receives(rig)).toHaveLength(before);
      expect(textsIn(cx).some(text => text.includes('# Back'))).toBe(false);
      expectOpen(rig, sessionId);
   });
});

describe('a stop inside a side trip', () => {
   it('[H] leaves the trip open, and the next prompt goes to the side profile', async () => {
      const rig = makeRig();
      const cx  = createCx();
      const writes = [
         act(() => {
            rig.writeMessage('PromptEngineer');
            doctorFile(rig, { status: 'waiting', next: undefined });
         }),
         say('Message written.'),
      ];
      scriptSideTrip(rig, [asks(rig), writes, [say('Doctor here.')], closesTrip(rig, 'Doctor', 'Enforcer')]);
      const sessionId = await openChat(rig);
      await sendPrompt(rig, sessionId, 'as Enforcer go');

      await sendPrompt(rig, sessionId, '@send to=PromptEngineer', cx);

      expect(trimmed(cx).at(-1)).toBe(notComplete('not_ready', 'Doctor', 'PromptEngineer'));
      expectOpen(rig, sessionId);
      expect(rig.scripted.alpha.seen).toHaveLength(0);
      await sendPrompt(rig, sessionId, 'go on');
      expect(rig.scripted.beta.seen.at(-1)).toMatchObject({ command: 'go on', options: { sessionId: 'doc-1' } });
      await sendPrompt(rig, sessionId, 'finish');
      expect(rig.commands.at(-1)).toBe(returnPrompt('Doctor'));
   });

   it('[H] a sent file does not end a trip', async () => {
      const rig = makeRig();
      const cx  = createCx();
      scriptSideTrip(rig, [[act(() => sentFile(dirOf(), 'Doctor', 'Enforcer')), say('Done.')]]);
      const sessionId = await openChat(rig);

      await sendPrompt(rig, sessionId, 'as Enforcer go', cx);

      expect(dataOf(rig, 'status_check').at(-1)).toMatchObject({ check: 'end', outcome: 'not_ready' });
      expect(dataOf(rig, 'loop_stopped')).toMatchObject([{ reason: 'status_not_confirmed' }]);
      expect(trimmed(cx).at(-1)).toBe(
         stopLine('status_not_confirmed', undefined, true, { from: 'Doctor', outcome: 'not_ready' }),
      );
      expect(textsIn(cx).some(text => text.includes('# Back'))).toBe(false);
      expectOpen(rig, sessionId);
   });
});
