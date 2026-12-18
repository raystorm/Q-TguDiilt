# Connecting a JetBrains IDE over ACP

The Q-TguDiilt workflow engine can run as an **ACP service** that a
JetBrains IDE connects to and drives. The IDE speaks the Agent Client
Protocol (ACP); the engine terminates ACP at its service boundary and
runs your workflow. No LLM provider needs to speak ACP.

## Prerequisites

- A JetBrains IDE with ACP client support
- Node.js available on your PATH
- A `registry.yaml` in `.workflow/acp/drivers/` (copy
  `registry.example.yaml` there once); the service does not start without
  it. See `docs/user/model-dispatch.md`
- The executable of the agent the registry prefers on your PATH and
  logged in (`kiro-cli` for the shipped example); see
  `docs/user/acp-agents.md`
- This repository present in your project

## Installation

The installer copies the engine and writes the ACP service sources into your repository.
See the [installer guide](installer.md) for setup and options.

```bash
node installer/install.mjs <your-project-path>
```

After installation, create `registry.yaml` (see "Prerequisites") and configure the connection below.

## Configure the connection

JetBrains launches the ACP service as a subprocess. Point it at the
service entry point by creating `~/.jetbrains/acp.json`:

```json
{
  "command": "node",
  "args": [
    ".workflow/acp/start.mjs"
  ]
}
```

Notes:

- The service is launched from your project directory; the operational
  log is written under `.workflow/work/` in that project.
- Adjust `command`/`args` to match how your environment runs the entry
  point (for example, a compiled `index.js` or a TypeScript runner).
- The installer writes `.workflow/acp/start.mjs` and all required dependencies into
  `.workflow/acp/package.json` and `.workflow/acp/package-lock.json`.
  Run `npm ci` there once after installation to prepare the service dependencies.

## Transport

The service communicates over **stdio** using JSON-RPC 2.0, framed as
newline-delimited JSON. This is provided by the official ACP SDK
(`@agentclientprotocol/sdk`); you do not configure it beyond the
`acp.json` above.

## Quickstart

1. Connect the IDE (see "Configure the connection") and open a chat.
2. Type `@as Architect analyze my repository and summarize its structure`.
3. When the profile ends with a `**Next**` line that names one profile, the service moves the
   workflow on. Watch the chat. Use the IDE's stop control to end it.

This section is completed when the installer is built.

## What a session looks like

From your side, a session follows this lifecycle:

1. **Connect** — the IDE starts the service and initializes the
   connection.
2. **New session** — each session maps to exactly one workflow.
3. **Prompt turns** — you send a prompt; the service shows the agent's
   reply and tool calls as they happen and returns a response. One prompt
   turn runs one workflow step.
4. **Disconnect** — closing the connection releases all sessions.

Only one prompt turn runs at a time per session. If you send a second
prompt while one is still running, the service rejects it and asks you
to retry once the current turn finishes. To interrupt a running turn,
use your IDE's cancel action (ACP `session/cancel`); see "Stopping a
turn".

## Running a workflow

You start the first profile yourself, for example `@as Planner write a story for user
search`. From there the service takes the workflow from profile to profile in the same chat,
inside the one prompt you sent. The IDE shows one long prompt with a continuous stream.

A profile ends its last message with a line like this:

```text
**Next**: Run `@handoff to=Planner`
```

When that line names exactly one profile after `@handoff`, the service first checks that the
profile marked itself ready. Before it wrote that line, the profile wrote a status file in
`.amazonq/work/status/`. The service goes on only when exactly one file written during this turn
says `ready` and hands off to the profile the line named. Then it takes a **changeover step**:

1. Shows `Changeover: sending @handoff to=Planner` and sends that command to the agent. The
   agent writes `.amazonq/work/current/HANDOFF.md`.
2. Checks that the handoff file was written for this step and names a known profile.
3. Shows `Changeover: sending @start` and sends it to a fresh agent session. That session
   activates the profile named in the file, with the driver and model that profile's registry
   entry asks for, and does the work.

The service repeats this until a profile's last message does not name exactly one next
profile, the profile did not mark itself ready, or you stop it. A profile may hand work back
to an earlier one, for example Enforcer to PromptEngineer. The service follows whichever
profile it names.

- **You no longer review each handoff** before the next profile starts. Watch the chat.
- **You can type the handoff yourself.** A prompt that holds `@handoff` or `/handoff` as a
  whole word counts. The service then runs the same checks as for a handoff it sent: no call
  refused, the handoff file written, and the status file saying `complete`. It sends `@start`
  when they pass. After a stop, typing `@handoff to=<Profile>` makes the service start the
  automated changeover process again.
- **Approvals still come to you.** The service never answers an approval for you. It waits
  until you do.
- **Side trips are carried on.** A line that suggests one `@send` starts a side trip (see "Side
  trips"). A line that suggests both a handoff and a send stops the service.
- **A prompt typed while the service is moving on** is rejected as "turn in progress". The
  workflow carries on.
- **There is no off switch and no limit on profile changes.** Stop is the way out.

## Side trips

A side trip lets the profile you are working with ask another profile for help, in the same
chat, and then carry on with the result. For example, Enforcer asks Doctor to look at a failure.
There is one side trip at a time. A profile starts one with a last message like this:

```text
**Next**: Run `@send to=Doctor`
```

The profile first writes its status file with `ready` and a send to that profile. Then the
service goes on, and you see these lines in the chat:

1. `Changeover: sending @send to=Doctor`. The profile writes `.amazonq/work/current/MESSAGE.md`,
   and last of all its status file with `sent` and a send to Doctor.
2. The service checks that no call of the step was refused, that the message was written for
   this step and names a known profile, that the chat has a profile, and that the profile's
   status file says `sent` for Doctor. If one check fails, no side trip starts (see "When the
   service stops").
3. `Changeover: sending @receive`, then `Side trip: Doctor`. Doctor starts in a fresh agent
   session, with the driver and model its registry entry asks for. Its work streams into the
   chat. The first profile's session is kept, not ended, while the side trip runs.
4. Doctor can send on to another profile in the same way, for example to PromptEngineer. Each
   move ends the session of the profile that sent it. The kept session is never ended.
5. The trip ends when a profile's last message suggests nothing and its status file says
   `complete`. The service then ends that session, shows the fixed return prompt it sends to
   the first profile, then the heading `# Back with Enforcer`. The first profile carries on in
   its own session, with everything it had before.

- **The return carries no result.** The prompt only says the side trip finished and names its
  last profile. The first profile finds the result in the files the trip changed and in the
  workflow log.
- **You can answer a question.** If a side-trip profile asks you something, its status file says
  `waiting`, the service stops and shows no line. Type your answer. It goes to that profile, and
  the trip can end in that prompt.
- **A side trip moves only by a send.** A handoff inside one, suggested or typed, stops the
  service with a line. Type `@send to=<Profile>` to move the trip.
- **A question does not start a trip.** If the profile asks you something instead of finishing
  the send, its status file says `waiting`, so the service does not send `@receive`. Answer,
  then type `@send to=<Profile>` again.
- **You can type the send yourself.** A prompt that holds `@send` or `/send` as a whole word
  counts, like a typed handoff: the service makes the same checks after the step (no call
  refused, the message file written, a profile in the chat, a status file that says `sent`) and
  then sends `@receive`. A chat with no profile cannot send. A prompt that holds both a handoff
  and a send stops.
- **Stop ends the turn only.** The side trip stays open, and your next prompt goes to the profile
  that was running.
- **Closing the chat ends everything**, including the kept session.
- **Not tested yet:** a trip that runs for many minutes, and two sessions of one agent at once.
  If the kept session did not survive, the return would fail with an error.

## What you see during a turn

The agent's reply appears as the agent writes it, not once at the end.
The tool calls the agent makes appear in the same chat, in order with the
text, each as a **card**.

- **A card** shows what the call is: its kind, the agent's title and, for
  a command or file call, the command or the file paths. These are what
  governance checked, so you see them even if the agent's title says
  something else. A card shows no diff while the call runs.
- **When you are asked,** the service retitles the card before the request
  with a title it makes (`Create /path`, `Run: <command>`; see "Approvals").
  The agent's later titles for that call do not change it. For a file edit
  with a change to show, the diff is added to the card too (see
  "Approvals"). IntelliJ did not show that card in a live check: a file
  edit showed no card, and a shell command showed IntelliJ's own terminal
  box.
- **The outcome** is added to the end of the card's title once governance
  has finished with the call:
  - `approved by governance`: a rule approved it and you were not asked.
  - `denied by governance`: a rule denied it, or the call had too little to
    judge (see "Missing information" in `acp-governance.md`). The card is
    marked failed.
  - `allowed by you` or `rejected by you`: your answer to an approval
    request. A rejection marks the card failed. "Reject and ask why" ends
    the card the same way as Reject.
  - `cancelled`: you stopped the turn, or the IDE cancelled the question.
  - `Approval process errored: request denied`: the question could not be
    asked or the answer was not understood, so the call was denied. The
    card is marked failed.
- **After "Reject and ask why"**, when the turn ends normally, a paragraph
  appears that you did not type. It is the service's follow-up to the agent,
  and the agent's answer comes after it (see "Approvals").
- **When the agent stops early**, the chat shows one line after the text
  and the turn ends. Your IDE shows it as ended for that reason, and you
  can send another prompt. If you stop a turn yourself, no line appears.
  - "The agent stopped because it reached its output limit; the reply may
    be cut off."
  - "The agent stopped because it reached its limit on requests in one
    turn; the work may be unfinished."
  - "The agent refused to continue this turn."

## When the service stops

The service stops after a turn when it cannot tell what comes next. The chat says why, except
where noted. You then type the next command.

- **The last message suggested no handoff:** no line.
- **Several next steps are suggested:** "Several next steps are suggested above. Enter the one
  you want, for example `@handoff to=<Profile>`." A handoff and a send in one line count as
  several.
- **The suggestion names no profile:** "The agent's next step names no profile to hand off
  to. Enter the command you want, for example `@handoff to=<Profile>`."
- **The profile is not known:** `"<word>" is not a known profile.` followed by the same
  "Enter the command you want" line. The word is shown as the agent wrote it, cut at 64
  characters.
- **A call in the handoff turn was not approved:** "`@start` was not sent: a call in the
  handoff turn was not approved: `<title>` (`<outcome>`). Run `@handoff to=<Target>` again."
  The service does not start the next profile after a handoff turn in which you rejected or
  cancelled a request, a rule denied a call, a request failed, or a call arrived after its turn
  had ended. The title is the call's kind and its first file or its command, not the title the
  approval request showed. The outcome is `denied` (a rule), `rejected`, `cancelled`, `errored`
  or `turn_ended`. If several calls were not approved, the line names the first and adds "and
  N more". A call that was not approved
  earlier, in the work before the handoff, does not count. A call you rejected with "Reject and
  ask why" does not stop the step by itself: the service sends the agent a follow-up first and
  decides the step after that turn (see "Approvals"). With the shipped rules every write
  to the engine's own files is a request (see `acp-governance.md`), so a handoff turn asks
  several times. Answer Allow to each, or the service does not send `@start`. Before
  `@receive` the same check gives "`@receive` was not sent: a call in the send turn was not
  approved: ... Run `@send to=<Target>` again."
- **The handoff file was not written:** "`@start` was not sent: the handoff file was not
  written for this turn, or it names a different profile (.amazonq/work/current/HANDOFF.md).
  Run `@handoff to=<Target>` again."
- **The message file was not written:** "`@receive` was not sent: the message file was not
  written for this turn, or it names a different profile (.amazonq/work/current/MESSAGE.md).
  Run `@send to=<Target>` again."
- **The chat has no profile:** "`@start` was not sent: this chat has no profile, so no status
  file can be checked. Enter `@as <Profile>`, then run `@handoff to=<Target>` again." After a
  send the line starts "`@receive` was not sent" and ends "then run `@send to=<Target>` again."
- **The profile did not finish the handoff:** "`@start` was not sent: the <Profile> status file
  does not say `complete` for <Target> (<outcome>). Run `@handoff to=<Target>` again." The
  profile writes `complete` last, after the handoff file, the clean-up, the log line and the
  auto-suspend update. If one of those steps failed or was refused, the profile writes
  `waiting` and says so, or writes nothing. Both give this line.
- **The profile did not finish the send:** "`@receive` was not sent: the <Profile> status file
  does not say `sent` for <Target> (<outcome>). Run `@send to=<Target>` again." The profile
  writes `sent` last, after the message file, the log line and the auto-suspend update. If one
  of those steps failed or was refused, or the profile asked you a question instead, it writes
  `waiting`, or writes nothing. All of these give this line, and no side trip starts.
- **A handoff inside a side trip:** "A side trip moves only by a send. Enter the command you
  want, for example `@send to=<Profile>`."
- **A suggested step the status file does not confirm:** "`@handoff to=<Target>` was not sent:
  the <Profile> status file does not say `ready` for it (<outcome>). Type
  `@handoff to=<Target>` to go on." In a side trip the command is `@send to=<Target>`.
- **A side trip did not end:** "The side trip did not end: the <Profile> status file does not
  say `complete` (<outcome>). Ask <Profile> to finish." A profile in a side trip that suggests
  nothing must have its status file say `complete`, or the trip stays open.

  The `outcome` in these lines, and in the `status_check` entry in `.workflow/work/acp.log`,
  says why:
  - `missing`: the profile wrote no status file, or the chat has no profile.
  - `stale`: the profile's status file was not written during this turn.
  - `ambiguous`: more than one status file of the profile was written during this turn.
  - `invalid`: the status file cannot be read or does not follow the format.
  - `not_ready`: the status file says the profile is still working or waiting, for example
    for your answer to a question. After a handoff, `waiting` means a step failed or was
    refused, and `ready` is not enough: the file must say `complete`. After a send the file must
    say `sent`: `waiting`, `ready` and `complete` are not enough.
  - `mismatch`: the status file hands off to another profile, or by another command. At the end
    of a side trip, a file that names any next step.

  Type `@handoff to=<Profile>` (or, in a side trip, `@send to=<Profile>`) yourself to go on.
- **A turn ended early or failed:** the usual line or error, then "Automatic changeover
  stopped." This second line appears only when the service sent a command in that prompt, or
  you typed a handoff or a send.
- **You pressed Stop:** no line. Nothing further is sent.

What each agent does when its context window fills is not known yet. If a turn ends early or
fails, the service stops as above. To carry on in a fresh chat, save the context with
`@suspend` and restore it with `@resume` in the new chat.

For causes and fixes, see [Troubleshooting a workflow run](acp-troubleshooting.md).

## Approvals

When a step needs your approval, the service shows you what you are
approving in this order:

1. The **specifics** of the action (the command, file paths and any tool
   parameters) go on the call's card, together with a title the service
   makes. The first text on the card says why the call asks. For a file
   edit with a change to show, the diff follows it.
2. One line in the chat: `Approval needed: ` and the same title, in code
   formatting. The sentences that say why the call asks follow the title.
   For a file edit with a change to show, the change follows them in the
   same message.
3. The approval request, which names the call with the same title, kind
   and paths, and carries the same reason and the same diff.

Text the agent writes meanwhile follows the request.

You answer with **Allow**, **Reject** or **Reject and ask why**. The last is described below.

The title is made by the service from what governance checked, never from
the agent's own title, so nothing the agent writes can pose as the action:

- **A file edit:** `Create <path>`, `Edit <path>`, `Overwrite <path>`, `Append <path>` or
  `Edit or create <path>`. The verb says what the agent's tool does to the file: Create makes a
  new file, Edit replaces part of a file, Overwrite writes a whole existing file again, and
  Append adds text to the end of a file. The service looks the path up in the file system when
  it asks you, so it knows whether the file exists. When it cannot tell (the lookup failed, the
  path is a URL, or the paths of one ask differ), it says Edit or create. A tool that does not
  say which write it is keeps plain Edit and Create. A relative path is looked up from the
  folder the service runs in, which is the folder the agent works in.
- **Several paths:** the verb once with a count, `Edit 3 paths: /a; /b; /c`.
- **A delete:** `Delete <path>`. **A move:** `Move: <path>, <path>`; the
  order does not say which way.
- **A shell command:** `Run: <command>`, the whole command, not cut.
- **A fetch, read, search, think or other tool:** the agent's own
  description, quoted and labelled, for example
  `Fetch (agent's description: "...")`. Nothing else says what such a call
  does, so one with no title is denied and not asked (see "Missing
  information" in the [governance guide](acp-governance.md)).
- After a governance failure the report may hold no paths, command or
  description. The title then ends in `(no details given)` or
  `(no description given)`.

**Why it asks.** Every approval request says why the call asks, in one or more fixed sentences,
so you can tell a rule you wrote from the default, and from something governance could not
check. The service writes the sentences, never the agent, so nothing the agent writes can pose as
the reason. A call that asks for several reasons has a sentence for each, and a reason is named
once however often it occurs. There are ten sentences, one for each reason:

- ``A governance rule asks for this: `<rule>`.`` A rule in the governance config says ask. Each
  rule that asks for the call is named, in code formatting, by its pattern. A rule with no
  pattern is named `#<position> kind=… path=… files=…`, with the position counted from 1.
- `No governance rule covers this, and the default is to ask.` No rule matched, and the
  config's `default` is `ask`.
- ``The command reads or writes a file (`>`, `>>`, `<`); the target is not checked.`` The
  command has a redirect. It is named whenever governance finds a redirect in a command that
  asks, also when a rule or the default asks as well.
- ``The command has `$(` or a backtick, which governance cannot check.`` Command substitution.
- ``The command has `#`, a tab or a line break, which governance cannot check.`` Any white space
  other than a plain space counts too.
- `The command's quotes do not close.`
- ``The command uses a `$` variable outside single quotes.``
- `Governance could not split the command.` The command cannot be taken apart, for example it
  ends in `&&`, or has an operator with no command next to it.
- ``The path holds `..`, so governance cannot tell where it points.`` A rule or the default
  would approve a path with a `..` segment, and the call asks instead.
- `Governance could not evaluate this action.` Governance failed while it checked the call. The
  call asks, as every failure does.

Only what makes the call ask is named. A rule or a default that approves a part of a command is
not.

The sentences show in three places: in the chat line, after the title and before the diff; as
the first text on the call's card; and as the first text of the approval request. Every kind of
call has them, including an edit with no diff to show.

- Each sentence is on its own line.
- When five or more rules ask, the sentences are a bulleted list, and the rule names are
  bullets under the rule sentence.
- The sentence that says why a diff is not shown (described below) comes first, and the sentence
  that says a line break was assumed comes last. The reasons come between them, in this order:
  the checks a command failed (substitution, special character, quotes, variable, could not
  split), then the rules, the default and the path with `..`, as the call has them, then the
  redirect.
- A command that fails several checks names every one of them, not only the first.

For example, `echo $X > out` asks for two reasons. The chat line shows its title and then:

```text
The command uses a `$` variable outside single quotes.
The command reads or writes a file (`>`, `>>`, `<`); the target is not checked.
```

**The diff.** For a file edit, the service shows the change, so you can decide with the change in
front of you:

- In the chat: below the sentences that say why the call asks, each file's path in code
  formatting, then its change in a code block: `--- path`, the old text, `+++ path` and the new
  text. A new file has only `+++ path` and the new text. Nothing the agent sends is cut: a long
  change shows whole.
- On the card and in the request: the same change as a diff, after the reason and the agent's
  own title, labelled `Agent's description:`. IntelliJ can draw it as a diff button.
- With Kiro, a replace shows the part that is replaced and a create shows the new content. An
  overwrite shows the file as it is now against the new content. An append shows the end of the
  file (its last 5 lines, or all of it when it is shorter) with the new text after it.
- Kiro puts an empty line between the old end of a file and the text it appends. The append diff
  shows that line, so you see it before you answer. After you allow the call, Kiro's own diff
  shows one newline less than it wrote; the one the service shows is the true one. This is how
  Kiro 2.22.0 joins an append, and a newer Kiro may join differently.
- The service reads the file to make the diff. It reads only for an edit it asks you about, only
  to show it to you, and it never changes the file. The text goes to the chat and the request,
  not to the agent and not to a log.
- The diff is the file at the moment you are asked. If the file changes before the agent
  writes, what is written can differ from what you saw. An append shows only the end of the
  file.
- The service shows text only, and reads at most 256 KiB of a file. A file with a NUL byte or
  text that is not valid UTF-8 counts as binary, and so does a file in another encoding, such as
  CP1252 or UTF-16. The new text the agent sends has no limit.
- When the current text cannot be shown, the service sends no diff (so IntelliJ shows no diff
  button) and one sentence says why. It is the first of the sentences that say why the call asks,
  in the chat line and on the card. The ask still works: you can allow or reject it. The service
  never shows such a file as a new file. The sentences are:
  - `Current content not shown: the file is binary.`
  - `Current content not shown: the file is larger than 256 KiB.`
  - `Current content not shown: the end of the file is larger than 256 KiB.` This is an append
    whose last 5 lines do not fit.
  - `Current content not shown: the file could not be read (EACCES).` The code in brackets is
    the system's reason, here no permission. A failure with no code has no brackets. An append
    to a file that does not exist reads this way too (`ENOENT`), and the call then fails after
    you allow it, because Kiro's append does not create a file.
  - `Current content not shown: the path is a URL, which is not read.`

  When the ask names more than one file, each sentence names its file, as in ``Current content
  not shown for `src/a.ts`: the file is binary.``
- When a driver gives no line break for an append, the diff is shown with the new text on a new
  line and no empty line before it, and one more sentence says so, after the reasons: `Line break
  assumed: the new text is shown on a new line, with no empty line before it. The agent may join
  it differently.` Kiro always gives its line break.

The chat line is service text. A line break in a command shows as `\n`,
and a backtick in a command cannot end the code formatting early, so a
command cannot start a second `Approval needed:` line. A long command
wraps.

**Reject and ask why.** A request in a turn has a third button, after Allow and Reject. It
rejects the call as Reject does: nothing runs, and the card ends "rejected by you" and is marked
failed. When the turn ends normally, the service then sends the agent one more prompt in the same
chat. You type nothing. The prompt shows in the chat as a paragraph of its own, and the agent
answers it. For one call it reads as follows (it is one paragraph, wrapped here):

```text
You asked for approval of `edit /repo/a.ts` and the user rejected it. Say exactly what you
asked to do (the command, or the file and the change) and why, then ask again.
```

- **Who writes it.** The service, never the agent. It names the call as the "was not approved"
  line does (see "When the service stops"): the call's kind, then its first file or its command,
  cut at 120 characters. It asks for the action as well as the reason, because some requests
  reach you with no file, diff or command shown.
- **Several calls.** When you used the button on several calls of one turn, one prompt names each
  call once, in the order they asked: "You asked for approval of `a`, `b` and `c`, and the user
  rejected each of them. For each, say exactly what you asked to do (the command, or the file
  and the change) and why, then ask again."
- **The next step waits.** A handoff or a send, typed or suggested by the agent, and the end of a
  side trip, all wait for the answer to the follow-up. The service decides from that turn's own
  result, so a suggestion the agent made in the first turn does not carry over.
- **A Reject in the follow-up turn.** If the agent asks again and you press a plain Reject, the
  step stops with the usual line (see "When the service stops") and the files stay as they are.
  Any other call of the first turn that was not approved still stops the step.
- **A limit of 3.** At most 3 follow-ups go in a row. After the third, the requests of that run
  offer Allow and Reject only. The count starts again at the first turn in which you did not use
  the button, and at your next prompt.
- **When none goes.** No follow-up goes after you stop the turn, after a turn that ended early
  or failed, or when the chat could not be shown the turn's text. The step is dropped.
- **A plain Reject sends nothing.** Only the third button sends a follow-up.
- **It is not a change of profile.** The follow-up has no "Changeover:" line and adds no
  `changeover_sent` entry to the log.

**What IntelliJ shows.** For a file edit the dialog shows **Allow**, **Reject** and **Reject
and ask why**, and IntelliJ can add a diff button when the request carries a
diff. The `Approval needed:` line names the file and the path, and for an
edit with a change to show it holds the diff too. IntelliJ draws the
dialog at the call's card, above the line, so read the line below the
dialog before you answer. For a shell command IntelliJ shows its own
terminal box with the full command, and the line below it repeats the
command. The dialog shows no reason, so read the sentences in the line
below it, or at the top of the card. For an edit with no diff to show (a
tool that gives none, or a file whose current text cannot be shown) it
shows no diff. After a Reject, with or without "ask why", IntelliJ draws
the card as the file name only. The service sends "rejected by you" in the
card's title, but IntelliJ does not draw it (seen in a live check with Kiro).

**The log.** The line, the title, the sentences, the names of the rules,
the command, the paths, the diff and the text of any file the service read
reach the chat only. No log entry holds them beyond what governance logged
before, which is a command cut short. The log holds the codes of the
reasons, and no sentence (see "Logging" in the
[governance guide](acp-governance.md)). A search of `acp.log` for
`Approval needed` can still match a command that contained those words.
"Reject and ask why" is logged as a Reject with one more field, `reason: explain`. The follow-up
text and the name of the call in it are not logged.

**What this does not prove.** The request shows what you are approving. It
does not prove that only approved calls run: when a call runs with no
request, the service logs a `governance_unrequested` warning and cannot
stop the call.

There is no "always allow" option. This is by design: the service offers
`allow_once` and `reject_once` only (Reject and "Reject and ask why" are both
`reject_once`), so each approval applies to that one action only. To stop being asked for an
action, configure a governance rule in `~/.jetbrains/acp.json` or the project's governance config
to set that action to `allow`. See the [governance configuration guide](acp-governance.md)
for how to set up rules.

## Stopping a turn

Use your IDE's stop (cancel) action to end a running turn. The service
passes the stop on to the provider, shows any text produced so far, and
ends the turn as cancelled. The session stays usable.

- **In a workflow:** Stop ends the automated changeover process at once and nothing further is sent. Stop
  is the only way to end it; a word typed in the chat does not. In a side trip the trip stays open.
- **Winding down:** the session stays busy until the provider has
  finished. A new prompt sent right after Stop can be rejected as "turn
  in progress"; wait a moment and retry.
- **Pending approvals:** an approval you have not answered yet is denied
  when you stop. Answering it afterwards, even with Allow, changes
  nothing and the action does not run.
- **Nothing is rolled back:** an action that already ran stays done.
- **Slow to stop:** if the agent does not answer the stop within 5
  seconds, the service ends that agent. Your next message starts a fresh
  agent, and the old session is gone (the service says so). Nothing is
  lost silently.
- **Disconnect:** closing the chat, or the IDE, ends that chat's service
  and its agent: every running turn stops, the agent is shut down, and
  all sessions are released. With Kiro this takes about a second, and the
  service exits within 10 seconds. A terminate, interrupt or hangup
  signal does the same. The exit status is 0 after a clean end and 1
  otherwise.

## Logs

The service writes two logs in `.workflow/work/`, both JSONL. Neither is
version-controlled.

- **`acp.log`** is the operational log. It records connection lifecycle
  events (connect, disconnect, session mapping), stops (`cancel_requested`,
  `turn_cancelled`) and errors with context. It can hold text from the
  service itself, such as start-up and configuration messages. It never
  holds text from an agent or a provider, or your prompts, replies, titles,
  diffs or tool input, with one exception: `changeover_reply`. When the service did not
  send `@start` or `@receive`, or did not follow a suggested step, it records the first 300
  characters of what the agent said in the turn it checked, with secrets removed before the
  text is cut. The removal works by pattern and is not a guarantee, so read the entry before
  you share the log. In a workflow it also records `changeover_sent` (each command the
  service sent), `loop_stopped` (why the service stopped), `status_check` (each status check,
  its kind and outcome) and `status_read_failed` (a status folder or file that could not be read,
  with the error code), with no agent text and nothing from a status file.
- **`acp-diagnostic.log`** is the diagnostic log. When an agent fails, the
  service writes one record about it: why it failed, the exit code or
  signal, and the last lines the agent printed. A failure is an agent that
  exits or crashes, breaks the protocol, answers a request with an error,
  needs a login, times out while starting, or cannot be started. The error
  in the chat ends with `full record: <path>`, naming this file.

The diagnostic log is always on and has no setting. It can contain output
from the agent, so read it before you share it. The service removes text
that looks like a secret, but this is a safeguard, not a guarantee. A
secret stored alone as a whole value, such as a message that is exactly
`key=secret`, is not caught.

Only the user can read the file (not enforced on Windows). It is capped at
1 MiB: when the next record would pass the cap, the file is renamed to
`acp-diagnostic.log.1`, replacing the earlier copy, and a new file starts.
To clear the log, delete both files.

If the diagnostic log cannot be opened when the service starts, the service
still runs. `acp.log` gets one warning, and no records and no
`full record:` line are written.

## Troubleshooting

- **The workflow stopped, or did not move on** — see
  [Troubleshooting a workflow run](acp-troubleshooting.md).
- **The IDE cannot start the service** — verify `command`/`args` in
  `~/.jetbrains/acp.json` and that Node.js is on your PATH.
- **The service stops at start** — the registry is missing or unusable.
  `.workflow/work/acp.log` has a `registry_startup_failed` entry naming
  the file and the problem; see `docs/user/model-dispatch.md`.
- **A reply starts with a notice about the preferred driver or model** —
  the registry's preference cannot be used, and the notice says what is
  used instead. See "When the preferred driver or model cannot be used"
  in `docs/user/model-dispatch.md`.
- **Prompts fail immediately with "before initialize"** — the IDE sent
  a request before the connection finished initializing; reconnect.
- **A prompt is rejected as "turn in progress"** — a previous turn is
  still running or still winding down after a stop; wait for it to
  finish or cancel it, then retry.
- **The session stays busy after Stop** — the driver in use cannot be
  interrupted, so the turn ends only when the driver finishes its
  current work. Wait, then retry. The log shows `cancel_requested` when
  the stop reached the service and `turn_cancelled` when the turn ended.
- **A turn fails with an error naming a stop reason** — the agent ended
  the turn by itself (it cancelled, or sent a reason the service does not
  know). The text shown before the error stays; send the prompt again. If
  this happened in the first turn of a chat, or of a reopened chat, the
  next message starts a new agent session, so the agent does not remember
  that turn, and the old agent stays idle until you close the chat.
- **Provider quota / authentication errors** — these surface as clear,
  actionable errors; resolve the provider issue (quota or re-login) and
  retry the turn.
- **The agent will not start, or fails the first turn** — see "When
  something goes wrong" in `docs/user/acp-agents.md`.
- **Check the logs** — `.workflow/work/acp.log` records what the service
  did and any errors encountered. `.workflow/work/acp-diagnostic.log`
  records why an agent failed; the chat error names it.
