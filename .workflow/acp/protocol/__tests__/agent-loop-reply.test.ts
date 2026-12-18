import { describe, it, expect } from 'vitest';
import { end, gate, say } from '../../drivers/__tests__/fake-governed-driver.js';
import { useTempDir } from '../../drivers/__tests__/catalog-fixtures.js';
import type { GovernanceRule } from '../../governance/types.js';
import {
   type LogEntry, type LoopRig, act, doctorFile, editReport, eventsOf, handoffTurn, loopRig, loopRoutes,
   nextLine, openChat, runHandoff, runSend, scriptSideTrip, sendPrompt, throws, wait,
} from './agent.helpers.js';

const dirOf = useTempDir();

const DENY_EDITS: GovernanceRule[] = [{ kind: 'edit', action: 'deny' }];

const makeRig = () => loopRig({ routes: loopRoutes, dir: dirOf(), rules: DENY_EDITS });

/** The data of every log entry of one event, in order. */
const dataOf = (rig: LoopRig, event: string) => eventsOf(rig.logger, event).map(entry => entry.data);

/** The `changeover_reply` entries of the prompts. */
const repliesOf = (rig: LoopRig) => eventsOf(rig.logger, 'changeover_reply');

/** A typed handoff whose turn writes nothing and says `text`. */
const unwritten = (rig: LoopRig, text: string) => runHandoff(rig, 'typed', [say(text)]);

// what the checked turn says, as a function of the text under test
const same = (reply: string) => reply;
const andSuggests = (reply: string) => `${reply}\n\n${nextLine('Enforcer')}`;

type Run = (rig: LoopRig, said: string) => Promise<unknown>;

// what the stop is, the reason it logs, what the checked turn says, how a prompt gets there
const REPLIED: Array<[string, string, (reply: string) => string, Run]> = [
   ['a handoff file that was not written', 'handoff_not_written', same, async (rig, said) => {
      await unwritten(rig, said);
   }],
   ['a status that is not complete', 'handoff_not_complete', same, async (rig, said) => {
      await runHandoff(rig, 'sent', [act(() => rig.writeHandoff('Enforcer')), say(said)]);
   }],
   ['a message file that was not written', 'message_not_written', same, async (rig, said) => {
      await runSend(rig, 'typed', [say(said)]);
   }],
   ['a send the status does not confirm', 'send_not_complete', same, async (rig, said) => {
      await runSend(rig, 'typed', [
         act(() => { rig.writeMessage('Doctor'); rig.writeSent('Enforcer', 'Planner'); }), say(said),
      ]);
   }],
   ['a suggested handoff the status does not confirm', 'status_not_confirmed', andSuggests,
      async (rig, said) => {
         rig.scripted.alpha.script([say(said)]);
         await sendPrompt(rig, await openChat(rig), 'as Planner go');
      }],
   ['the end of a side trip the status does not confirm', 'status_not_confirmed', same,
      async (rig, said) => {
         const waiting = act(() => doctorFile(rig, { status: 'waiting', next: undefined }));
         scriptSideTrip(rig, [[waiting, say(said)]]);
         await sendPrompt(rig, await openChat(rig), 'as Enforcer go');
      }],
];

describe('the diagnostic of a reply that claimed a changeover step', () => {
   it.each(REPLIED)('[H] %s: logged once, at info, before the stop', async (_label, reason, said, run) => {
      const rig  = makeRig();
      const text = said('The profile said so.');

      await run(rig, text);

      expect(repliesOf(rig)).toEqual([{
         level: 'info', event: 'changeover_reply',
         data:  { sessionId: expect.any(String), reason, excerpt: text },
      }]);
      const names = rig.logger.entries.map((entry: LogEntry) => entry.event);
      expect(names.indexOf('changeover_reply')).toBeLessThan(names.lastIndexOf('loop_stopped'));
   });

   const TWO_SUGGESTIONS = 'Done.\n\n**Next**: `@handoff to=Planner` or `@handoff to=Enforcer`';

   // the stop, why the test names it, how a prompt gets there
   const OTHER_STOPS: Array<[string, string, (rig: LoopRig) => Promise<unknown>]> = [
      ['no suggestion', 'no_suggestion', async rig => {
         rig.scripted.alpha.script([say('Done.')]);
         await sendPrompt(rig, await openChat(rig), 'as Planner go');
      }],
      ['several suggestions', 'several_suggestions', async rig => {
         rig.scripted.alpha.script([say(TWO_SUGGESTIONS)]);
         await sendPrompt(rig, await openChat(rig), 'as Planner go');
      }],
      ['no target', 'no_target', async rig => {
         rig.scripted.alpha.script([say('Done.\n\n**Next**: Run `@handoff`')]);
         await sendPrompt(rig, await openChat(rig), 'as Planner go');
      }],
      ['an unknown profile', 'unknown_profile', async rig => {
         rig.scripted.alpha.script([say('Done.\n\n**Next**: Run `@handoff to=Nobody`')]);
         await sendPrompt(rig, await openChat(rig), 'as Planner go');
      }],
      ['a call that was not approved', 'call_refused', async rig => {
         await runHandoff(rig, 'typed', [gate(editReport), ...handoffTurn(rig, 'Enforcer')]);
      }],
      ['a chat with no profile', 'no_profile', async rig => {
         rig.scripted.alpha.script(handoffTurn(rig, 'Enforcer'));
         await sendPrompt(rig, await openChat(rig), '@handoff to=Enforcer');
      }],
      ['a handoff inside a side trip', 'handoff_in_trip', async rig => {
         scriptSideTrip(rig, [[say(nextLine('Planner'))]]);
         await sendPrompt(rig, await openChat(rig), 'as Enforcer go');
      }],
      ['an abnormal end', 'abnormal_end', async rig => {
         rig.scripted.alpha.script([say('Cut.'), end('refused')]);
         await sendPrompt(rig, await openChat(rig), 'as Planner go');
      }],
      ['a failure', 'failed', async rig => {
         rig.scripted.alpha.script([throws(new Error('boom'))]);
         await sendPrompt(rig, await openChat(rig), 'as Planner go').catch(() => undefined);
      }],
      ['a cancel', 'cancelled', async rig => {
         rig.scripted.alpha.script([wait('w')]);
         const turn = sendPrompt(rig, await openChat(rig), 'as Planner go');
         await rig.scripted.alpha.reached('w');
         await rig.agent.cancel({ sessionId: rig.chats[0] });
         await turn;
      }],
      ['a handoff that went through', 'no_suggestion', async rig => {
         await runHandoff(rig, 'sent', handoffTurn(rig, 'Enforcer'));
      }],
   ];

   it.each(OTHER_STOPS)('[H] a stop for %s logs no reply', async (_label, reason, run) => {
      const rig = makeRig();

      await run(rig);

      expect(dataOf(rig, 'loop_stopped').at(-1)).toMatchObject({ reason });
      expect(repliesOf(rig)).toEqual([]);
   });

   it('[H] the excerpt is the turn that was checked, not the turn before it', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([
         act(() => rig.writeStatus('Planner', 'Enforcer')),
         say(`WORK-TEXT done.\n\n${nextLine('Enforcer')}`),
      ]);
      rig.scripted.alpha.script([say('HANDOFF-TURN-TEXT and nothing written.')]);

      await sendPrompt(rig, await openChat(rig), 'as Planner go');

      expect(repliesOf(rig).map(entry => entry.data.excerpt))
         .toEqual(['HANDOFF-TURN-TEXT and nothing written.']);
   });

   it('[H] for a suggestion the status does not confirm, it is the turn that suggested', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([say(`WORK-TEXT done.\n\n${nextLine('Enforcer')}`)]);

      await sendPrompt(rig, await openChat(rig), 'as Planner go');

      expect(repliesOf(rig)[0].data.excerpt).toMatch(/^WORK-TEXT done\./);
   });

   // the length of the text, the length of the excerpt
   it.each([[100, 100], [300, 300], [301, 300], [5000, 300]])('[H] a text of %i characters gives %i', async (
      long, kept,
   ) => {
      const rig  = makeRig();
      const text = 'word '.repeat(long).slice(0, long);

      await unwritten(rig, text);

      expect(repliesOf(rig)[0].data.excerpt).toBe(text.slice(0, kept));
   });

   it('[H] text from a driver that does not stream is read the same', async () => {
      const rig = makeRig();
      rig.scripted.alpha.script([say('Planner works.')]);
      rig.scripted.alpha.script([], { text: 'NOSTREAM-TEXT' });
      const sessionId = await openChat(rig);
      await sendPrompt(rig, sessionId, 'as Planner go');

      await sendPrompt(rig, sessionId, '@handoff to=Enforcer');

      expect(repliesOf(rig)[0].data.excerpt).toContain('NOSTREAM-TEXT');
   });

   it('[H] secrets in the text are redacted', async () => {
      const rig   = makeRig();
      const token = 'a1b2c3d4e5'.repeat(4);
      const ghp   = `ghp_${'Ab1'.repeat(12)}`;

      await unwritten(rig, `Done. ${token} Bearer abc123def456 token=${ghp}`);

      const logged = JSON.stringify(rig.logger.entries);
      for (const secret of [token, 'abc123def456', ghp]) { expect(logged).not.toContain(secret); }
      expect(repliesOf(rig)[0].data.excerpt).toContain('[redacted]');
   });

   it('[H] a secret that the cut would have split does not leak its start', async () => {
      const rig   = makeRig();
      const token = 'a1b2c3d4e5f6a7b8'.repeat(4);

      await unwritten(rig, `${'word '.repeat(55)}${token}`);

      expect(repliesOf(rig)[0].data.excerpt).not.toContain(token.slice(0, 16));
   });

   it('[H] redaction that makes the text longer does not pass the limit', async () => {
      const rig = makeRig();

      await unwritten(rig, 'key=1 '.repeat(100));

      expect(repliesOf(rig)[0].data.excerpt.length).toBeLessThanOrEqual(300);
   });

   it('[H] the agent\'s text is in the log in this one entry only', async () => {
      const rig = makeRig();

      await runHandoff(rig, 'sent', [act(() => rig.writeHandoff('Enforcer')), say('SECRET-TEXT')]);

      expect(repliesOf(rig)[0].data.excerpt).toContain('SECRET-TEXT');
      const others = rig.logger.entries.filter((entry: LogEntry) => 'changeover_reply' !== entry.event);
      expect(JSON.stringify(others)).not.toContain('SECRET-TEXT');
   });

   it('[H] a turn that said nothing is still logged, with an empty excerpt', async () => {
      const rig = makeRig();

      await runHandoff(rig, 'typed', []);

      expect(repliesOf(rig).map(entry => entry.data.excerpt)).toEqual(['']);
   });

   it('[H] line breaks in the text are kept', async () => {
      const rig = makeRig();

      await unwritten(rig, 'line one\nline two');

      expect(repliesOf(rig)[0].data.excerpt).toBe('line one\nline two');
   });
});
