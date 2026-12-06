# Troubleshooting a workflow run

Problems you can meet while the service moves a workflow from profile to profile. For
connection, start-up and agent problems, see "Troubleshooting" in `acp-jetbrains.md` and
"When something goes wrong" in `acp-agents.md`.

## The service stopped

The chat lines are listed under "When the service stops" in `acp-jetbrains.md`. What to do:

- **Several next steps, no profile named, or an unknown profile:** type the command you want,
  for example `@handoff to=Planner`. The service checks the handoff file and starts that
  profile.
- **The handoff file was not written:** see the next section.
- **"A side trip moves only by a send":** a profile in a side trip suggested or you typed a
  handoff. Type `@send to=<Profile>` to move the trip, or answer the profile that is running.
- **The message file was not written:** see "The message file was not written".
- **A call was not approved:** see "A call was not approved".
- **The profile did not finish the handoff, or a suggested step is not confirmed:** the line
  names the status file's outcome. See "The profile did not finish the handoff".
- **"Automatic changeover stopped.":** the turn ended early or failed. Read the line or error
  above it. The text already shown stays. Send a prompt to carry on in the same profile, or
  type a handoff.
- **No line at all:** the profile's last message suggested no handoff, you pressed Stop, or the
  delivery to the IDE failed. If the profile should have handed off, its last message must end
  with a line such as ``**Next**: Run `@handoff to=Planner` ``. Look for `loop_stopped` in
  `.workflow/work/acp.log`; its `reason` says why the service stopped (see "Reading the log").
  Type the handoff yourself.

## The handoff file was not written

The service checks `.amazonq/work/current/HANDOFF.md` before it sends `@start`. It stops when
the file is missing, was not written during this step, or names a different profile than the
one the service sent. Likely causes:

- The agent did not expand `@handoff`. The service sends it as plain prompt text, and the
  agent has to follow the saved prompt.
- The agent wrote another profile under `## To`.

Open the file and read `## To`. Then type `@handoff to=<Profile>` again, or correct the file
and type `@start`.

## The message file was not written

The service checks `.amazonq/work/current/MESSAGE.md` before it sends `@receive`, as it checks
the handoff file before `@start`. It stops when the file is missing, was not written during
this step, or names a different profile than the one the service sent. The causes and the fix
are the same: open the file and read `## To`, then type `@send to=<Profile>` again.

## A call was not approved

The service sends `@start` after a handoff turn, and `@receive` after a send turn, only when
every tool call of that turn was approved. The line names the first call that was not, as its
kind and its first file or its command, and its outcome. This is not the title the approval
request showed (`Edit /path`, `Run: <command>`):

- `denied`: governance denied it, by a rule or because the call had too little to judge (see
  "Missing information" in `acp-governance.md`).
- `rejected`: you rejected the request.
- `cancelled`: you cancelled the request, or the IDE did.
- `errored`: the request failed, or the answer was not understood.
- `turn_ended`: the agent reported the call after its turn had ended.

A call that was not approved in an earlier turn, such as the work before the handoff, does not
count. A call that was refused and then allowed in the same turn still stops it.

Run the command the line names. With the shipped rules a handoff turn asks several times,
because every write to the engine's own files is a request: answer Allow to each. If a rule
denies a call you want to allow, change the rule (see `acp-governance.md`). The
`governance_outcome` entries in `.workflow/work/acp.log` show how each call ended.

## The profile did not finish the handoff

The service sends `@start` only when the profile's status file says `complete` for the target.
The profile writes it last, after the handoff file, the clean-up of `.amazonq/work/current/`,
its `handoff_sent` log line and its auto-suspend update. The service does not read
`workflow.log` and does not check those steps itself. The outcome in the line says what the
service found:

- `not_ready`: the file says `waiting`. A step failed or was refused, and the profile said so.
- `stale` or `missing`: the profile wrote no new status file during this turn. A step may have
  been refused before the profile could write it.
- `mismatch`, `invalid` or `ambiguous`: the file names another target or command, does not
  follow the format, or there is more than one fresh file.

Read the profile's last message and the `changeover_reply` entry in `.workflow/work/acp.log`,
then type `@handoff to=<Target>` again. A suggested step that the status file does not confirm
(`ready` is needed) is handled the same way: type the command the line shows.

## A side trip stays open

A stop inside a side trip does not end it. The first profile's session is kept until the trip
ends or you close the chat. Your next prompt goes to the profile that was running, so you can
answer its question or ask it to finish.

- **The trip does not end:** the last profile's status file must say `complete` and have no
  `next`. A `waiting` file, a `ready` file, a stale file or none stops the service with the
  line "The side trip did not end: ...", which names the outcome. Look for `status_check` with
  `check: end` in `.workflow/work/acp.log`.
- **You cannot end a trip by typing in the chat.** Ask the running profile to finish, or close
  the chat. Closing the chat ends the kept session too.
- **The return failed:** the kept agent session may have ended while the trip ran. This has not
  been tested for long trips. Start the first profile again in a new chat and use the files the
  trip changed.

## The profile is not known

Names and aliases are matched exactly, ignoring case. There is no fuzzy matching. The names
are in `.workflow/rules/_PROFILES.md`.

## The chat stops responding

Seen once: a Builder chat in IntelliJ sat idle while the user was away, and the chat lost its
ACP connection to Kiro. Restarting the chat was not enough. Restarting the whole IDE brought
the conversation back.

It is not known whether a prompt that is still running survives a long wait. A workflow keeps
one prompt open for as long as it runs, and this has not been tested. The same holds for the
kept agent session of a long side trip.

## Two chats in one project

There is one `HANDOFF.md` and one `MESSAGE.md` per project. Two chats that run an automated
changeover process at the same time share them and can overwrite each other's files.
Run one workflow at a time in a project.

## Reading the log

`.workflow/work/acp.log` holds one entry for each command the service sent and one for each
stop:

```text
grep -E 'changeover_sent|loop_stopped|changeover_reply' .workflow/work/acp.log
```

- `changeover_sent`: `sessionId`, `from` (when the chat had a profile), `to`, `trigger`
  (`handoff`, `start`, `send`, `receive` or `return`) and `profileHop`. A profile hop is one
  change of profile. A `@handoff` and its `@start` share one number, and so do a `@send` and its
  `@receive`. Each move in a side trip is the next number, and the return is one more.
- `loop_stopped`: `sessionId`, `reason`, `profileHop` and `word`. `word` is set for an unknown
  profile only. It is redacted and cut at 64 characters.
- `changeover_reply`: `sessionId`, `reason` and `excerpt`. It is logged just before
  `loop_stopped` when the stop is `handoff_not_written`, `handoff_not_complete`,
  `message_not_written` or `status_not_confirmed`. `excerpt` is the first 300 characters of what
  the agent said in the turn the service checked, with secrets removed first. Use it to see
  whether the profile claimed a step (for example "handoff written") that the files do not show.
- The reasons are `no_suggestion`, `several_suggestions`, `no_target`, `unknown_profile`,
  `call_refused`, `handoff_not_written`, `message_not_written`, `handoff_in_trip`,
  `status_not_confirmed`, `handoff_not_complete`, `no_profile`, `abnormal_end`, `failed` and
  `cancelled`.

`changeover_sent` and `loop_stopped` hold no agent text. `changeover_reply` is the one entry that
does, so read it before you share the log.
