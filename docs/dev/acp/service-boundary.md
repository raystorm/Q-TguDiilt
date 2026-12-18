# ACP Service Boundary

The ACP Service Boundary lets a JetBrains IDE run the Q-TguDiilt
workflow engine over the Agent Client Protocol (ACP). The boundary
**terminates** ACP at the protocol layer and translates ACP session turns to
and from the existing provider-neutral driver layer. LLM providers stay
ACP-agnostic — they are reached only through a driver.

## Architecture

The official ACP SDK (`@agentclientprotocol/sdk`) owns the protocol:
transport and JSON-RPC framing, method dispatch, version negotiation,
and unknown-method handling. The boundary owns translation and session
lifecycle.

```
JetBrains IDE
   │  ACP (JSON-RPC 2.0 over stdio)
   ▼
@agentclientprotocol/sdk        ← transport, framing, dispatch
   │  typed handler calls
   ▼
translation seam                ← ACP ⇄ driver translation
   │  driver.execute(...)
   ▼
drivers (Kiro, Copilot, ...)    ← provider-neutral driver layer
   │
   ▼
LLM provider (ACP-agnostic)
```

The entry point assembles the SDK stdio transport, the
translation agent (`createAgent`), a session store, the Driver Catalog
and dispatch resolver built from the driver registry, the governance
engine, and a file logger, then serves the ACP client. The entry point
is wrapped by a launcher that handles Node.js setup
and process initialization before starting the service. The governance
config, the profile names and the registry are each loaded once at startup,
in that order, and the catalog is built before the server connects. A
missing or malformed config, a profile names file that fails, or a registry
or catalog that fails (missing file, unknown key, entry without `module`,
profile entry without `model`, empty `drivers:`, every driver failing,
defaults that select no working driver), fails closed before any request is
served. The registry failure is logged at error level as
`registry_startup_failed` with the registry path, and the process exits
non-zero. The registry path comes from one lookup: `registry.yaml` in
the drivers folder, found from the service's own files, with no
launch-time setting.

The profile names come from `.workflow/rules/_PROFILES.md`, found the same
way by `profilesPath()`. A test replaces
that function, as it does the registry lookup. A names file that is missing,
cannot be read, or lists an alias twice (capitals ignored) throws
`ProfileError`. It is logged at error level as `profile_names_startup_failed`
(`filePath`, `problem`) before the registry is read, and the process exits
non-zero. After the registry loads, each `profiles:` key that is not an exact,
case-sensitive canonical name logs one warn `profile_key_unknown` (`key`);
an alias or a different case warns too, and the service keeps starting. The
agent reads the changeover files under `process.cwd()`, which the entry point
passes as `workDir`.

## Transport

stdio, JSON-RPC 2.0, newline-delimited JSON (`ndJsonStream` from the
SDK). A JetBrains IDE launches the entry point as a subprocess via
`~/.jetbrains/acp.json`. The entry point wires SDK methods
(`initialize`, `session/new`, `session/load`, `session/prompt`,
`session/cancel`) to boundary handlers; on stdin EOF it disconnects.

## Translation seam

The seam is deliberately narrow: **one turn maps to exactly one
`driver.execute(...)`**. A `session/prompt` runs one turn, or several when
changeover steps follow (see "Changeover step").

- Inbound ACP prompt content (text blocks) is concatenated into a single
  command string.
- `driver.execute(command, options)` runs the step on the session's
  driver (`catalog.get(record.driver)`), with the session's model in
  `options.model` (`auto` included). If the session has a prior driver
  session, its id is passed via `options.sessionId`. A profile activation
  that changes the driver drops the id first (see "Profile activation"), so
  the id is only ever used with the driver that issued it.
- `options.onUpdate` is supplied on every turn. The agent's text and tool
  calls reach the client as the driver reports them (see "Streaming" and
  "Tool-call cards"). `DriverResult.text` is sent once at the end only
  when the driver streamed no text.
- `DriverResult.sessionId` → stored on the session record for
  continuity across turns.
- `options.onToolCall` is supplied on every turn: the first, a later
  one, and a resumed session. It answers each tool call the driver
  reports through governance (see "Tool-call governance"). A driver
  that does not declare tool-call governance support is rejected before
  any work.
- `options.signal` is supplied on every turn. It aborts when the client
  cancels the turn or the connection ends (see "Cancel and wind-down").
  A driver may honor it; a driver that ignores it still conforms.
- A turn returns its stop reason (`end_turn`, `cancelled` after a cancel,
  or an abnormal-end reason, see "How a turn ends") only after every
  update was delivered. A turn with no text and no tool calls sends no
  update.

An empty prompt (no text content) is rejected with a clear error.

The seam is split by concern:

- the wiring and the ACP session methods (`createAgent`)
- asks and tool calls: governance, cards, approval requests
- the title of an approval request, and the chat line before it
- the diffs of an ask, and why a diff is not shown
- reading a file for display only, with a size cap
- one turn, one `driver.execute` (`runTurn`)
- profile activation (`applyActivation`, `governedDriver`, `releaseDriverSession`)
- the automated changeover process (`runLoop`)
- stop reasons, the chat lines of a stop, and the loop's state
- side trips: the return prompt, their chat lines, the end of a trip

## Streaming

Agent text and tool calls reach the client while the turn runs. `prompt`
gives the driver an `onUpdate` callback (the driver side is in
`acp-driver-core.md`) and sends each update as a `session/update`.

- **Order.** Every `session/update` the service sends in a prompt goes
  through one update sink, created per prompt. Sends
  leave in the order they were queued and each waits for the one before
  it to settle, so a slow client cannot reorder them. Nothing the service
  writes itself (an ask detail, an outcome) overtakes an earlier agent
  update.
- **Asks keep their place.** When the driver reports a tool call, the
  handler takes its place in the sink's order at once. Agent updates that
  arrive while governance and the user decide leave after the ask detail
  and the approval request, not before.
- **Fallback.** A driver that never calls `onUpdate` still conforms: its
  `DriverResult.text` is sent once, at the end. Text a driver streamed is
  never sent again. A turn with no text sends no text chunk.
- **Flush.** `prompt` returns or rejects only after every queued update
  was delivered or dropped, so a failure reaches the client after what
  the turn produced.
- **Delivery failure.** The first failed send in a prompt is logged once
  as `update_delivery_failed` (warn; `sessionId` and `failureKind` only,
  never the error text), and every later send in that prompt is dropped.
  The turn carries on to its end, and a failed send no longer fails the
  prompt. If the detail of an ask cannot be sent, the approval request is
  not sent and the call is denied (`ask_failed`).
- **After the turn.** The sink closes when the prompt ends. An update a
  driver sends after `execute` settled is ignored.
- **Warnings.** The warning for an unsafe setting is part of the turn
  text. Found between turns, it is the first text of the next turn; found
  during a turn, it appears where it happened.
- **No placeholder.** The `Working on it...` message is gone. A reply
  starts with the notice, if there is one, or with the agent's first
  update.

Updates and cards write no log entries of their own.

## How a turn ends

`DriverResult.end` says why the agent ended the turn; absent reads as
`completed`. The service maps it to the stop reason the IDE receives:

- `completed` → `end_turn`.
- `output_limit` → `max_tokens`, after the line "The agent stopped because
  it reached its output limit; the reply may be cut off."
- `request_limit` → `max_turn_requests`, after the line "The agent stopped
  because it reached its limit on requests in one turn; the work may be
  unfinished."
- `refused` → `refusal`, after the line "The agent refused to continue
  this turn."

The line is sent after the turn's text and before the response, and the
end is logged as `turn_ended_abnormally` (info; `sessionId` and `end`
only). The session stays usable.

- **Cancel wins.** A turn that was cancelled and also ended abnormally
  returns `cancelled`, sends no line, and logs both entries.
- **Normal end.** A normal end is a `completed` turn that was not
  cancelled. Only a normal end clears the record's `notice`, which stops
  it from leading the next replies. An abnormal end, a cancel and a
  failure keep the notice.
- **The agent stops by itself.** An agent that cancels a turn we did not
  cancel, or ends it with a stop reason the driver does not know, makes
  the driver throw `AgentStopReasonError`, naming the reason. The prompt
  fails like any driver failure (`prompt_failed`), the text already shown
  stays, and the session stays usable.

## Tool-call cards

Every tool call the driver reports through `onUpdate` is a card in the
chat, in order with the text, including calls that never ask (read,
search, think) and calls a rule decides. The service keeps the card state
for one turn and drops it when the turn ends, so nothing crosses turns.

- **Announce and update.** The first update for a call is an ACP
  `tool_call`; later ones are `tool_call_update`s that carry only what
  the driver update carried. A report for a call whose card was never
  sent announces the card first. The card id combines the service's turn
  counter with the agent's call id, so an agent that reuses a call id in
  a later turn, or in a new downstream session, gets a different card.
- **What a card shows.** The kind, the title (`Tool call` when the agent
  gave none), the status (`running` is sent as `in_progress`), and for a
  command or file call the command (as `rawInput: { command }`) or the
  paths (as locations). That is what governance matched, so a title that
  says something else cannot hide it. A card never carries a diff, other
  raw input or content blocks. The one exception is the detail update of
  an ask (see "Ask flow"), which carries the specifics as `rawInput` and,
  for an edit with a diff to send, `content`. A card carries content only
  from an ask: the first card, every stream update and the outcome update
  carry none.
- **The title base.** The card keeps a title base, the text the outcome
  follows. Until the call is asked it is the agent's last title. The ask
  sets it to the title the service made (`Create /path`, `Run: <command>`)
  and marks the call asked; from then on the agent's titles for that call
  do not reach the card. A call that was never asked keeps the agent's
  title.
- **Outcome.** When governance has finished with a call, the card's title
  becomes `<title base> - <outcome>`, in one update that carries only
  the title and, for a failure, the status. A call that was asked ends as
  `Create /full/path - allowed by you`:
  - `approved by governance`: a rule approved the call.
  - `denied by governance`: a rule denied it, or the report was unusable.
    The status is `failed`.
  - `allowed by you`, `rejected by you`: the user's answer to an ask. A
    rejection sets the status `failed`. "Reject and ask why" ends as
    `rejected by you` too.
  - `cancelled`: the turn was cancelled, or the IDE answered the ask
    cancelled.
  - `Approval process errored: request denied`: the answer was not
    understood or the ask failed, so the call was denied. The status is
    `failed`.
- A later title from the agent keeps the outcome, once. The outcome never
  goes into the card's content, which would erase what the IDE shows. If
  the sink is dead (see "Delivery failure"), the outcome is not seen.
- **The ask.** See "Ask flow". The detail goes on the call's card, which
  it retitles, and the approval request names the call with the same
  fields.

## Session lifecycle & mapping

The session store maps **each ACP session to
exactly one `workflowId`** and tracks:

- `workflowId` — generated on `session/new`; distinct sessions get
  distinct workflows.
- `driverSessionId` — the driver's continuity id, updated after each
  turn.
- `driver` and `model` — resolved when the session opens, and again by each
  profile activation.
- `profile` — the canonical name of the profile the last applied activation
  found. A new or reopened session has none until one is applied.
- `parked` — set while a side trip is open: the main thread's driver, model,
  driver session id and profile, kept until the trip ends. The record's own
  fields are always the session that is running (see "Side trips").
- `notice` — the one chat line the next turn leads with. Cleared when a turn
  ends normally (see "How a turn ends").
- `activeTurn` — the per-session in-flight flag.
- `abort` — the abort controller of the in-flight turn; set and cleared
  together with `activeTurn`.

Lifecycle:

- `initialize` — marks the connection initialized.
- `session/new` — resolves the driver and model (registry defaults, no
  profile), then creates a session record with a fresh `workflowId`. A
  resolution failure rejects the call and leaves no record.
- `session/load` — re-establishes a session bound to a supplied
  `workflowId` (resume), resolved the same way as a new one. A loaded
  session starts with no driver continuity id.
- `session/cancel` — aborts the active turn; the only interrupt. It does
  not free the session (see "Cancel and wind-down"). A cancel with no
  active turn, an unknown session, or a second cancel is an idempotent
  no-op.
- disconnect (stdin EOF or a termination signal) — aborts every active
  turn, closes every driver in the catalog, then releases all mappings
  (`closeAll`), so nothing leaks.

### Concurrency: reject-with-retry

Only one turn runs per session at a time, and that holds through a
cancel. A second prompt while a turn is in flight, or still winding down
after a cancel, throws `TurnInProgressError` (`retryable: true`); the
in-flight turn is unaffected and the client may retry after it
completes. A session never runs two turns at once. The flag is set before
a profile activation is resolved and cleared after the turn, so resolution,
the release of an old driver session and the turn are one step.

### Driver selection and the notice

The session store does not choose the driver. `newSession` and
`loadSession` call `resolver.resolve()` with no profile, before any record
exists. Only a prompt that holds a profile activation resolves again (see
"Profile activation"), so the driver and model change under a session only
through an activation. If the catalog has no driver of that name, `prompt`
rejects before the turn starts and the session stays free.

When the catalog has a notice (the preferred driver or model cannot be
used), the first `agent_message_chunk` of a turn carries it, before any
other update, for new and reopened sessions alike. It repeats on every
turn until one turn of that session ends normally (see "How a turn
ends"). A cancelled, failed, rejected or abnormally ended turn does not
count. Opening a session sends nothing. Without a notice the updates are
unchanged. A profile activation sets the notice again, as described next.

### Profile activation

`applyActivation(record, command)` applies the profile a
prompt activates. `prompt` calls it after the active-turn flag is set and
before it fetches the driver; it does not touch the flag. The user's text
reaches the driver unchanged.

- **Finding.** `detectActivation` looks for
  a command: the whole word `@name` or `/name` anywhere in the text, or
  plain `as` at the start of the text. The commands are `as`, `dr`, `epr`,
  `start` and `receive`. The first one found decides, and case is ignored.
  After `as`, the next word minus one trailing `,.:;` is the name. Any other
  word is ignored without a log entry.
- **Shortcuts.** `@dr` is Doctor and `@epr` is Enforcer, from a two-entry
  table (`SHORTCUT_PROFILES`). Each shortcut is a
  saved prompt that activates one fixed profile, and the service cannot see
  inside the prompt. With the changeover commands, this table is the only
  fixed workflow vocabulary in the service. A new profile-activating prompt
  needs a new entry.
- **Changeover.** `@start` reads `HANDOFF_PATH` and `@receive` reads
  `MESSAGE_PATH`, two constants
  (`.amazonq/work/current/HANDOFF.md` and `MESSAGE.md`), under `workDir`.
  `readChangeoverTarget` returns the first non-empty line under an exact
  `## To` heading, read at every command and never cached. It never throws:
  a missing file or no such line finds no profile. The path never comes
  from the command text.
- **Names.** `ProfileNames.resolve` returns the canonical spelling of a name
  or alias, ignoring case, from the file loaded at startup. A word that is
  not a name, or no target, logs `profile_unknown` and changes nothing.
- **Applying.** The resolver is called with the canonical name. A throw
  leaves the record as it was, and the prompt fails with an error that
  begins `profile "<name>": `. Otherwise, a different driver releases the
  old driver session first (`release`, awaited) and drops the continuity id;
  the new driver starts a session with this turn. The same driver keeps the
  id, and the model switches on the existing session. A release that fails
  is logged as `release_failed` and the turn goes on. Then the record gets
  the driver, model and profile. A model the agent does not offer fails the
  turn with the existing `ModelUnavailableError`, and the record keeps the
  new choice.
- **Notice.** Every resolution sets `notice`. A result with a `substitution`
  gets one line: `Profile "<p>" asks for [driver "<d>", ]model "<m>"; using
  driver "<d2>", model "<m2>" (<reason>).` A result that matches its entry
  has none. A profile with no entry resolves to the registry defaults and
  gets the catalog's notice again. The line leads the next replies until a
  turn ends normally; a new resolution replaces it.

Profile events, all in `.workflow/work/acp.log` and logged after the
activation was applied. The prompt text is never logged; an unknown name is
redacted and cut to 64 characters.

| Event                          | Level | Fields                                  |
| ------------------------------ | ----- | --------------------------------------- |
| `profile_unknown`              | info  | `sessionId`, `source`, `reason`, `word` |
| `profile_activated`            | info  | `sessionId`, `profile`, `source`        |
| `profile_reactivated`          | warn  | `sessionId`, `profile`, `previous`      |
| `profile_switched`             | warn  | `sessionId`, `profile`, `previous`      |
| `release_failed`               | warn  | `sessionId`, `failureKind`              |
| `profile_names_startup_failed` | error | `filePath`, `problem`                   |
| `profile_key_unknown`          | warn  | `key`                                   |

- `profile_unknown`: `source` is `prompt` or `changeover`; `reason` is
  `unknown name` or `no target`; `word` is set for an unknown name only.
- `profile_activated`: logged for a changeover activation only, with
  `source: changeover`. The switches `@start` and `@receive` make are
  expected, so they log nothing else.
- `profile_reactivated`: a user activation while the session already has a
  profile; `previous` is that profile. `profile_switched` is added when the
  new profile differs. A first user activation logs neither.

Every resolution is also logged by the resolver (`dispatch_resolved`, with
the profile and the source).

### Changeover step

After a turn that ended normally, the service can move the workflow to the next profile on its
own. That is a changeover step. `prompt` wraps its turns in `runLoop`, which
repeats steps until one cannot be taken. `runTurn` runs one turn: the notice, one
`driver.execute`, and the text the driver did not stream. All steps of a prompt run under the
prompt's one active-turn flag, abort signal and update sink, so the IDE sees one long prompt.
The steps keep no state of their own except the record's `parked` slot (see "Side trips"),
and there is no off switch and no hop cap.

After each turn:

- A turn that was cancelled stops the steps (`cancelled`). A turn that ended abnormally stops
  them (`abnormal_end`). A failed delivery to the IDE stops them (`failed`), because they
  would otherwise run unseen. The abort signal is read after every wait.
- A turn in which the user answered a request "Reject and ask why" does not decide the step.
  The loop sends one follow-up prompt in the same session and runs another turn first (see
  "Reject and ask why"). The step, its start time and the profile hops stay as they are.
- A prompt that holds both a handoff and a send, typed (`detectHandoff` and `detectSend`), stops
  after its turn with `several_suggestions`. A completion block that holds both stops the same way.
- If the last command was a handoff (typed by the user, found by `detectHandoff`, or sent by
  the service), the gate runs (see "The gate before `@start` and `@receive`"), then
  `applyActivation(record, '@start', { fresh: true })`. `@start` always runs in a fresh
  downstream session. The old one is released after the profile is resolved. A profile that
  cannot be resolved keeps the old session. Inside a side trip a handoff stops with
  `handoff_in_trip` and nothing is checked (see "Side trips").
- If the last command was a send (typed, found by `detectSend`, or sent by the service), the
  gate runs (see "The gate before `@start` and `@receive`"): the refused-call check, then
  `checkHandoff` on `MESSAGE_PATH`, then the profile check and the `receive` status check. Then
  `applyActivation(record, '@receive', ...)` starts the target in a fresh session (see "Side
  trips").
- Otherwise `parseCompletionBlock` reads the turn's text. One distinct known handoff target, or
  one distinct known send target, goes on; anything else stops. `checkStatus` runs with the
  command to confirm, `handoff` or `send`. Only a `confirmed` result sends `@handoff to=<Profile>`
  or `@send to=<Profile>` (canonical name) in the same session; any other result stops. In a side
  trip a block that suggests nothing is the end of the trip, not a stop: `checkStatus` runs with
  `end`.

Each command the service sends is shown first as its own paragraph, "Changeover: sending
`<command>`", and reaches the provider as plain prompt text. The service gives no approvals.
An ask uses the existing ask flow and the service waits for the user.

**Completion block.** The block is the last line that begins with `**Next**` at its first
character, and every line after it. Lines between triple-backtick fences are ignored. Only
single-backtick code spans are read; text outside a span, bold and headings are never read.

- A span is a handoff suggestion when it starts with `@handoff` or `/handoff` (any case, whole
  word). It is a send suggestion when it starts with `@send` or `/send`. A send suggestion
  starts or moves a side trip; it never sends a handoff.
- The profile name is what follows `to=` (any case), or the rest of the span when there is no
  `to=`. `@handoff Planner` and `@handoff to=Planner` are the same suggestion. One trailing
  `,` `.` `:` or `;` is removed. Names match profile names and aliases exactly, ignoring case.
  There is no fuzzy matching.
- Stop reasons, in order of testing: no handoff and no send span is `no_suggestion`. A handoff
  span and a send span together is `several_suggestions`. Two or more distinct suggestions of
  one command is `several_suggestions`; a bare span counts as one. One bare span is
  `no_target`. One unknown name is `unknown_profile`.

**Handoff check.** Before `@start`, `checkHandoff` requires that
the file was modified at or after the start of the handoff turn (modification time only), that
`## To` names a known profile, and, for a handoff the service sent, that it is that profile.
A typed prompt counts as a handoff when `@handoff` or `/handoff` is a whole word anywhere in
it. Its arguments are not read. The same check runs on `MESSAGE_PATH` before `@receive`, and a
typed prompt counts as a send the same way (`detectSend`).

**Status check.** Before the steps continue, `checkStatus` reads the
status files in `STATUS_DIR` (`.amazonq/work/status`, a constant, under
`workDir`). The prose of the turn only triggers the read; the file confirms. A file never causes
a handoff by itself. The profiles write the files, named `<profile>-<workflowId>.json`; the
service only reads, and never writes, renames or deletes in the folder. `checkStatus` takes the
command it checks, `handoff`, `send`, `start`, `receive` or `end`, and `expected`, the profile the
block named, or for `start` and `receive` the one the changeover file names (`end` ignores it).
`handoff` and `send` confirm a suggestion; `start` confirms that the sending profile finished
the whole handoff; `receive` confirms that the sending profile finished the whole send; `end`
confirms that the profile of a side trip is done. The check for a suggestion runs only
when the completion block names one known target, or, inside a side trip, when it suggests
nothing, and not before any other stop. After a handoff turn, sent or typed, once the handoff
file passes, the `start` check runs for the profile of the chat. After a send turn, sent or
typed, once the message file passes, the `receive` check runs for it the same way. A chat with no
profile stops with `no_profile` and nothing is read. The check is synchronous and never throws.

The first step that applies decides the outcome:

| Outcome     | When                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------ |
| `missing`   | No folder, no file of this profile, or the chat has no profile (nothing is read)           |
| `stale`     | Files of this profile exist, but none was modified since the turn started                  |
| `ambiguous` | More than one file of this profile was modified since the turn started                     |
| `invalid`   | The one fresh file is too large, unreadable, or not what the format allows                 |
| `not_ready` | `status` is not `ready` (for `start` and `end`: not `complete`; for `receive`: not `sent`) |
| `mismatch`  | `next.command` or `next.to` is not what was checked (for `end`: any `next`)                |
| `confirmed` | None of the above                                                                          |

- **Which files count.** Names that start with `<profile>-` and end with `.json`, compared as
  written, case included. `<profile>` is the canonical name of the chat's profile. Everything
  else in the folder is never read: `.gitkeep`, other profiles' files, directories.
- **Fresh.** Modified at or after the start of the turn, by modification time only; the text of
  a file never decides freshness. A stale file is not read and does not count, so a leftover from
  an earlier turn or workflow never confirms and never makes a fresh file `ambiguous`. A
  later turn, or a hop back to the same profile, needs a new write. The follow-up of "Reject and
  ask why" is no step: it does not move the start, so a file written before it still counts.
- **Ambiguity across workflows.** The workflow id is part of the file name, so two workflows
  that run the same profile at once leave two fresh files. The check does not choose between
  them; it stops.
- **What is read.** At most `STATUS_MAX_BYTES` (16384) bytes; a larger file is `invalid`. Only
  `schema` (must be `1`), `profile` (must be the chat's profile), `status`, `next.command` and
  `next.to`. Other fields, including `workflowId`, are not read. No value is run or used as a
  path. A `ready` file (for `start`, a `complete` file; for `receive`, a `sent` file) needs a
  `next.command` and a `next.to` that are non-empty strings, or it is `invalid`.
- **What confirms.** For a `handoff`: `status` exactly `ready`, `next.command` exactly `handoff`,
  and `next.to` resolving through the profile names to the target the block named, so an alias
  confirms. For a `start`: `status` exactly `complete`, `next.command` exactly `handoff`, and
  `next.to` resolving to the target the handoff file names. For a `receive`: `status` exactly
  `sent`, `next.command` exactly `send`, and `next.to` resolving to the target the message file
  names. Only the word `sent` confirms a send: `waiting`, `ready`, `started` and `complete` are
  `not_ready` whatever `next` holds, and so are `Sent`, `SENT` and a `sent` with a space around
  it. A `complete` file never confirms a `handoff` or a `send`, even with `next` kept, and a
  `ready` file never confirms a `start` or a `receive`. A `sent` file never confirms a
  `handoff`, `send`, `start` or `end`.
- **Read errors.** A folder or file that is not there is `missing` and silent. Any other error
  gives `failureCode`, the error's `code` (`ENOTDIR`, `EISDIR`, `EACCES`, or `UNKNOWN`): `missing`
  for the folder, `invalid` for a listed file.

A result other than `confirmed` ends the steps. For a `handoff`, `send` or `end` check the stop
reason is `status_not_confirmed`, and the chat shows one line (see "Stop reasons"). For a `start`
check it is `handoff_not_complete`, and one chat line says what was not sent, why (the outcome
word) and the command to type, `@handoff to=<Target>`. For a `receive` check it is
`send_not_complete`, with the same three parts and the command `@send to=<Target>`.

| Event                | Level | Fields                                     |
| -------------------- | ----- | ------------------------------------------ |
| `status_check`       | info  | `sessionId`, `profile`, `check`, `outcome` |
| `status_read_failed` | warn  | `sessionId`, `code`                        |

`status_check` is logged once per check, with `profile` left out when the chat has none.
`check` is `handoff`, `send`, `start`, `receive` or `end`. A chat with no profile makes no
`start` or `receive` check and logs no `status_check` for it.
`status_read_failed` comes first when `failureCode` is set, at most once per check. Neither
holds agent text or anything from a status file: no value, path or error message, only the
session id, the profile, the check, the outcome and the error code.

**The gate before `@start` and `@receive`.** After a handoff turn or a send turn, sent or typed,
three checks run in this order, and the first failure decides. A stop at any of them comes
before `applyActivation`, so it parks nothing, releases nothing and resolves no profile.

1. No tool call of the turn was refused. `runTurn` returns the turn's `refused` list, one
   `{ title, outcome }` per call, with `explain: true` on a call the user answered "Reject and ask
   why". A call is refused when its outcome is `denied`, `rejected`, `cancelled` or `errored`
   (see "Tool-call cards"), or when a driver reports it after its turn ended (`turn_ended`). A
   call marked `explain` does not count (see "Reject and ask why"). The gate reads the list once
   the turn's text is delivered. It is one array for the turn and `runTurn` never copies it, so a
   late call that arrives before the gate runs counts, and one that arrives after the command went
   out does not. When the turn had follow-ups, the gate reads the lists of every turn of the run
   the same way. A refusal in an earlier turn, such as the work turn before a typed handoff, does
   not count. A call refused and then allowed in the same turn still stops it. The check reads no
   file and needs no profile. Stop reason `call_refused`.
2. The changeover file was written for this turn and names the target (`checkHandoff`). Stop
   reasons `handoff_not_written` and `message_not_written`, or `unknown_profile`.
3. The chat has a profile (`no_profile` otherwise, and nothing is read), and the sender's status
   file says what the command needs. For a handoff: `complete` for the target (the `start`
   status check), stop reason `handoff_not_complete`. For a send: `sent` for the target (the
   `receive` status check), stop reason `send_not_complete`. The target is what the changeover
   file names, also for a typed command.

The title of a refused call is made by the service (`titleOf`): the kind,
then the first path or the command, with backticks removed and line breaks turned into spaces,
cut at 120 characters. The agent's own title is never used.

The service never reads or writes `workflow.log`. The profile's clean-up of `work/current/`, its
`handoff_sent` log line and its auto-suspend update are attested only by the status file:
`complete` is the profile's last write, made after those steps. A step that failed or was
refused leaves `waiting` with no `next`, or no new status at all. Both stop `@start` with
`handoff_not_complete` and the same line (`not_ready`, or `stale` or `missing`), whatever the
profile's text says. A refused call among those steps is caught by the first check. A step that
is skipped silently is not caught.

A send is attested the same way: `sent` is the profile's last write, made after the message
file, its log line and its auto-suspend update. A step that failed or was refused leaves
`waiting` with no `next`, or no new status at all, and `@receive` is not sent
(`send_not_complete`, with `not_ready`, `stale` or `missing`), whatever the profile's text says.
A profile that stopped to ask the user also leaves `waiting`, so a question never opens a trip.

**Stop reasons.** One vocabulary in code, chat and log: `no_suggestion`, `several_suggestions`,
`no_target`, `unknown_profile`, `call_refused`, `handoff_not_written`, `message_not_written`,
`handoff_in_trip`, `status_not_confirmed`, `handoff_not_complete`, `send_not_complete`,
`no_profile`, `abnormal_end`, `failed`, `cancelled`. The first four come from the completion
block.

- Every stop except `no_suggestion`, `cancelled` and a failed delivery sends one chat line. The
  unknown name is shown as the agent wrote it, cut at 64 characters. A stop before `@start` or
  `@receive` has three parts: what was not sent, why, and the command to type. For a handoff the
  command is `@handoff to=<Target>`, for a send `@send to=<Target>` (`<Profile>` when the target
  is not known, as for a typed command; a chat with no profile writes `<Profile>` for the
  sender). The lines:
  - `call_refused`: "`@start` was not sent: a call in the handoff turn was not approved:
    `<title>` (`<outcome>`). Run `@handoff to=<Target>` again." For a send: "`@receive` was not
    sent: a call in the send turn was not approved: ... Run `@send to=<Target>` again." With
    several refused calls the first is named, then " and N more".
  - `handoff_not_written`: "`@start` was not sent: the handoff file was not written for this
    turn, or it names a different profile (<path>). Run `@handoff to=<Target>` again."
  - `message_not_written`: "`@receive` was not sent: the message file was not written for this
    turn, or it names a different profile (<path>). Run `@send to=<Target>` again."
  - `no_profile`: "`@start` was not sent: this chat has no profile, so no status file can be
    checked. Enter `@as <Profile>`, then run `@handoff to=<Target>` again." After a send turn the
    line is: "`@receive` was not sent: this chat has no profile, so no status file can be
    checked. Enter `@as <Profile>`, then run `@send to=<Target>` again." The turn picks the line.
  - `handoff_not_complete`: "`@start` was not sent: the <Profile> status file does not say
    `complete` for <Target> (<outcome>). Run `@handoff to=<Target>` again."
  - `send_not_complete`: "`@receive` was not sent: the <Profile> status file does not say `sent`
    for <Target> (<outcome>). Run `@send to=<Target>` again." The target is the profile the
    message file names, also for a typed send.
  - `status_not_confirmed`, a suggested command: "`<Command>` was not sent: the <Profile>
    status file does not say `ready` for it (<outcome>). Type `<Command>` to go on."
  - `status_not_confirmed`, the end of a side trip: "The side trip did not end: the <Profile>
    status file does not say `complete` (<outcome>). Ask <Profile> to finish."
  - `several_suggestions`, `no_target`, `unknown_profile` and `handoff_in_trip` keep their lines.
- `abnormal_end` and `failed` send "Automatic changeover stopped." only when the service sent a
  command in the prompt, or the prompt was a typed handoff or send.
- `no_suggestion`, `cancelled` and a failed delivery send no line.

**Profile hop.** `profileHop` counts profile changes. A `@handoff` and its `@start` share one
number. A `@send` and its `@receive` share one number, each move inside a side trip is the next
one, and the return prompt is one more. A typed handoff's `@start` and a typed send's `@receive`
are hop 1.

| Event              | Level | Fields                                             |
| ------------------ | ----- | -------------------------------------------------- |
| `changeover_sent`  | info  | `sessionId`, `from`, `to`, `trigger`, `profileHop` |
| `loop_stopped`     | info  | `sessionId`, `reason`, `profileHop`, `word`        |
| `changeover_reply` | info  | `sessionId`, `reason`, `excerpt`                   |

`changeover_sent` is logged once per command sent; `from` is left out when the chat has no
profile yet, and `trigger` is `handoff`, `start`, `send`, `receive` or `return`.
`loop_stopped` is logged once per prompt that reached its first turn; `word` is set for an
unknown profile, redacted and cut at 64 characters.
`changeover_reply` is logged once, before `loop_stopped` and the chat line, for five stops:
`handoff_not_written`, `handoff_not_complete`, `message_not_written`, `send_not_complete` and
`status_not_confirmed`.
These are the stops where the agent may have said a step was done that the files do not show.
`excerpt` is the first 300 characters of what the agent said in the turn that was checked (for a
suggested command, the turn that suggested it). The whole text is redacted first and then cut, so
a secret the cut would split is still caught. It is empty when the turn said nothing.
`changeover_sent` and `loop_stopped` hold no agent text.

**Late tool calls.** A tool call a driver reports after its turn ended is denied without
evaluation and logged as `governance_outcome` with `reason: turn_ended` (see "Failure
handling").

**Extension points.**

- `parseCompletionBlock`: the grammar above.
- `checkHandoff`: the check before `@start`.
- `checkStatus`: the check before the steps continue.
- `titleOf`: the title of a refused call, which the follow-up of "Reject and ask why" names too.
- `followUpPrompt` and `MAX_FOLLOW_UPS`: the wording of the follow-up and the limit of 3.
- `detectHandoff` and `detectSend`: what counts as a typed handoff or send.
- `runLoop`, `runTurn`, `applyActivation` and the end of a trip: the steps.

The parser and the checks take the profile names from the same source as profile activation.
The service sends plain prompt text, so a skill or custom tool is reached through the agent
(which expands the saved prompt) or through a driver (see `extending-drivers.md`). The steps
need no change for either.

### Side trips

A side trip runs one profile after another in the chat you are watching, then returns to the
profile that started it. Two threads run: the main thread and at most one side trip. `@handoff`
writes `HANDOFF.md` and `@start` reads it; `@send` writes `MESSAGE.md` and `@receive` reads it.
From the main thread `@send` starts a trip. Inside the trip `@send` moves it to the next profile.
The trip is open while the record's `parked` slot is set; the steps keep nothing else.

- **Start.** A turn ends with one `@send to=<Profile>` suggestion and `checkStatus` with `send`
  confirms the sender's file. The service shows "Changeover: sending `@send to=<Profile>`" and
  sends it to the sender's session. The sender writes `MESSAGE.md` and, as its last step, sets its
  own file to `sent` for the target. After that turn the gate runs: the refused-call check,
  `checkHandoff` on `MESSAGE_PATH`, the profile check and the `receive` status check. Then
  `applyActivation(record, '@receive', { fresh: true, park: true })` resolves the target first,
  and only then saves the sender's driver, model, session id and profile in `record.parked`.
  The sender's session is not released. A target that cannot be resolved changes nothing. The
  service shows "Changeover: sending `@receive`" and the line `Side trip: <Profile>`, and the
  target starts in a fresh session on the driver and model its registry entry asks for.
- **Inside the trip.** Only `@send` moves it. Each move runs the same gate, with the `receive`
  check reading the status file of the profile that is running, and releases that profile's
  session once the next target is resolved. A stop at the gate leaves the trip open and the
  running session unreleased. A move never releases the parked session. A handoff in a trip,
  suggested or typed, stops with `handoff_in_trip` and sends nothing.
- **End.** A turn in the trip ends normally and suggests nothing, and `checkStatus` with `end`
  confirms the profile's file: fresh, `complete`, no `next`. Ending the trip
  releases the running session (a failure is logged as `release_failed` and does not stop the
  trip's end), puts the parked driver, model, session id and profile back on the record, and
  empties the slot. The profile is not resolved again, so the main thread resumes on the driver,
  model and session it had.
- **Return.** The service shows "Changeover: sending `<prompt>`", then the heading
  `# Back with <Profile>` as a paragraph of its own, then sends the restored session one fixed
  prompt: "The side trip to <Profile> is finished. Its results are in the files it changed and in
  the workflow log. Continue your work." The heading names the canonical profile of the restored
  session and holds no rule count and no workflow id. No `Back to` line is shown with it. The
  prompt names the last profile of the trip and carries no result. It holds no `@` or `/` word
  and does not begin with `as`, so it is never taken for a command. The return is one profile
  hop. After it the main thread goes on as before: a handoff suggested in the return turn is
  carried.
- **Between prompts.** A stop leaves the trip open, for example `status_not_confirmed` when a
  side profile asked a question. The user's next prompt goes to the running (side) session, and
  the trip can end in that prompt. A prompt sent while a turn runs is rejected as a turn in
  progress.
- **Typed commands.** `@send` or `/send` as a whole word is carried like a typed handoff: the
  gate runs (the refused-call check, the message-file check, the profile check and the `receive`
  status check), then `@receive` starts the target, with no comparison with the typed argument.
  A chat with no profile cannot send. Inside a trip it moves the trip. A typed handoff inside a
  trip stops with `handoff_in_trip`. A prompt that holds both stops with `several_suggestions`.
- **Cancel, failures, disconnect.** A cancel in a side turn ends the turn and releases nothing;
  the trip stays open and the next prompt carries on in the side session. A cancel in the return
  turn finds the slot already empty. An abnormal end, a failed delivery or a throw in a side
  turn stops the prompt and keeps the trip open. A return turn that fails ends the prompt after
  the side session was released. Disconnect aborts the turn and closes every driver, so the
  parked session ends with the rest, and the store is emptied.
- **Origin.** Every message written for a trip carries `## Origin`, the profile that started
  the trip: the first message names its sender and a later message copies it. The last profile
  ends "Close this tab and return to [origin] tab". The service does not read the field; it
  returns to the parked session.

The trip adds no log event. `changeover_sent` has the triggers `send` and `receive` (the start
and each move) and `return`, and `status_check` says which check ran.

### Cancel and wind-down

`prompt` creates an `AbortController` when it sets the active-turn flag
(after the rejection checks) and passes its `signal` to the driver. The
controller lives on the session record, set and cleared with the flag.

`session/cancel` with an active turn aborts it once and logs
`cancel_requested`. It does **not** free the session: the flag and
controller are cleared only when `driver.execute` settles. Until then a
new prompt gets the retryable `TurnInProgressError`.

When the turn settles after an abort:

- The turn is cancelled if the driver result says so or the signal is
  aborted, whatever the result holds. Text already shown stays and is not
  repeated; partial text a driver did not stream is sent once.
  `turn_cancelled` is logged, and the prompt returns
  `stopReason: 'cancelled'`. The session stays usable.
- The driver session id is stored only when it is non-empty (a turn
  cancelled before a downstream session existed has none).
- A driver that throws after the abort is also a cancel: the prompt
  returns `stopReason: 'cancelled'` and `turn_cancelled` is logged with
  `failureKind`. Without an abort a throw is unchanged (`prompt_failed`,
  the error surfaces).

After the abort the tool-call handler denies at once: no governance
evaluation, no detail update, no approval request. An ask that is
already open ends as a deny however it ends (a late Allow, Reject, a
cancelled answer, or a failed or invalid ask), and nothing waits for an
unanswered ask. A cancel never rolls anything back: a call that already
ran stays done.

A driver that ignores the signal still conforms. A cancel on it leaves
the session busy until `execute` settles.

### Disconnect

Stdin end, SIGTERM, SIGINT or SIGHUP, whichever comes first, runs
`onDisconnect` once through the shutdown handler.
The service then exits: 0 after a clean
disconnect, 1 when the disconnect failed or took longer than 10 seconds
(`DISCONNECT_BOUND_MS`). Signal handling on Windows is best effort and
untested.

In order, `onDisconnect` aborts every active turn, awaits
`catalog.closeAll()`, releases all session mappings, and logs
`disconnect`. `closeAll()` tries every driver, so one failing `close` does
not stop the others, and it rethrows the first failure. That failure is
logged as `close_failed` with `failureKind` only, the sessions are still
released, there is no retry, and `onDisconnect` then rethrows that error,
which gives the non-zero exit.
Calling it twice is harmless.

A session has no end event of its own. The client runs one service
process per chat, so closing the chat is the disconnect, and a session's
agent runs until then. Stop sends `session/cancel` and ends the turn
only. If a client ever shares one connection across chats, a
session-scoped release would be the planned extension.

### Before-initialize guard

The stable ACP SDK does not enforce initialize ordering, so the boundary
rejects any request that arrives before `initialize`. Throwing inside a
handler becomes a JSON-RPC error response, not a server crash.

## Tool-call governance

`prompt` builds a handler per turn over that turn's session and client
context, so concurrent reports share no state. Each report gets a
`callId` and is evaluated by the governance engine:

- `approve` — the driver is told approve; the user is not asked.
- `deny` — the driver is told deny; the user is not asked.
- `ask` — the ask flow below. Allow is approve; anything else is deny.

An allow covers that one report only; nothing is remembered.

## Ask flow (governance approvals)

Governance asks are surfaced to the IDE user as **three messages, in
order**. The service names the call in all of them with a title it makes,
never one the agent wrote:

1. A detail `session/update` carrying the full specifics — command, file
   paths, diff/patch, tool parameters — as an `AskDetails` payload in
   `rawInput`. It also carries `kind`, the `title` and, when the report
   has paths, `locations` (every usable path, in the report's order,
   as given). The payload holds `agentTitle` (the agent's title, labelled
   as display text, never used as a command or as the title), and `note`
   when governance could not evaluate. For a call with an id it is a
   `tool_call_update` on the call's card, with no status; its title
   becomes the card's title base. For a report with no id it is a
   `tool_call` of its own, with an id the service makes
   (`status: 'pending'`); that card gets no outcome, and a report with no
   id that a rule decides gets no card. The detail update also carries
   `content`: the block of sentences that say why the call asks, and, for
   an edit with diff blocks to send, the diff blocks (see "Why it asks" and
   "The diff").
2. One chat line, as a paragraph of its own: `Approval needed: ` and the
   title in a markdown code span (`approvalLine`). Each line break in the
   title is shown as the two characters `\n`, and the fence is one
   backtick longer than the longest run of backticks in the title, so a
   command cannot start a second line or close the span. The block of
   sentences follows the title, and then, for an edit, each diff block to
   send (see "The chat line").
3. The approval request (`session/request_permission`) with allow and reject
   options, and a third, "Reject and ask why", when the turn offers it (see
   "Reject and ask why"). Its `toolCall` holds the same fields as the detail update
   (`toolCallId`, `kind`, `title`, `locations`, `rawInput` and `content`),
   so the IDE shows the same thing whichever message it renders. The
   exported `ask()` helper (an ask with no tool
   call) sends a card of its own, titled with the command or
   `Requested action`, no chat line, and its request names no card.

The user MUST see the specifics (message 1) and the line (message 2)
before the approval request (message 3). Neither the IDE's dialog nor
the agent's own ask presentation is relied on to carry them. In a live
IntelliJ check the dialog for a file edit showed only Allow and Reject,
so the line is the only reliable place that names the file; for a shell
call IntelliJ drew its own terminal box with the full command, and the
retitled card was not visible. The request shows what is approved; it
does not prove that only approved calls run (`governance_unrequested`).

`AskDetails` is the governance ⇄ boundary contract:
governance produces it, the boundary delivers it.

The user's answer is one of `allow`, `reject`, `explain`, `cancelled`, or `invalid`
(a missing outcome or an unknown option, which includes `explain` when the request did not offer
it). Only `allow` approves.

### The title

Made from the report's own fields; no agent text is in it except where
noted. A path is shown in full, as given, in the report's order; a blank
entry is left out. A command is not redacted and not cut.

- `edit`: `Create <path>`, `Edit <path>`, `Overwrite <path>`, `Append <path>` or
  `Edit or create <path>`. With several paths the verb comes once, with a count:
  `Edit 3 paths: /a; /b; /c`. No usable path: `Edit (no details given)`.
- `delete`: `Delete <path>`, with the same form for several paths.
- `move`: `Move: <path>, <path>`. The order says nothing about direction.
- `execute`: `Run: <command>`.
- `fetch`, `other`, `read`, `search`, `think`: the label (`Fetch`,
  `Other tool`, `Read`, `Search`, `Think`) and the agent's title, quoted,
  as `Fetch (agent's description: "<title>")`. These kinds have nothing
  else that says what the call does, which is why a blank title is denied
  (`missing_details`) before the ask.
- A report that governance never checked (a governance failure asks with
  a note) may lack what its kind needs: the title then ends in
  `(no details given)`, or `(no description given)` for the five kinds
  above.

The verb follows from which write the driver reports (`write`: `replace`, `whole` or `append`, see
`drivers/EXTENDING.md`) and from looking each path up in the file system, both at the moment of
the ask. A path is found, missing (the file system says it does not exist, and nothing else went
wrong) or not judged (the look-up failed, or the path is a URL). One path gives:

| Write reported | Found     | Missing | Not judged     |
| -------------- | --------- | ------- | -------------- |
| `replace`      | Edit      | Create  | Edit or create |
| `whole`        | Overwrite | Create  | Edit or create |
| `append`       | Append    | Append  | Edit or create |
| none           | Edit      | Create  | Edit or create |

With several paths the verb is the one every path gives, else Edit or create. A driver that
reports no write keeps the plain Edit and Create. Nothing the agent writes picks the verb, and the
agent's diff is not used for it. A replace of a missing file is still Create. An abort during the
look-up or a read ends the call as `cancelled` before anything is shown.

A relative path is resolved against the service's folder before it is judged or read
(the folder the service runs in, taken when the ask is made). The driver starts the agent there,
so the agent's relative paths mean the same files. The service ignores the `cwd` of IntelliJ's own
`session/new`. The title shows the path as the agent gave it, because governance judged that
spelling. A diff block carries the resolved path, which IntelliJ can open. A URL path starts with
`<scheme>://` or with `file:` (any letter case). It is caught before anything is resolved, because
resolving it would give a wrong but plausible `<folder>/file:/x`, and it is neither looked up nor
read. A drive-letter path such as `C:\work\a.ts` has no `://`, so it is an ordinary path.

### Why it asks

Every ask says why. Governance gives the decision its `causes`: one or more codes, each once, in
the order the engine found them (see `governance-engine.md`). The service maps each code to one
fixed sentence (`reasonSentence`), so nothing the agent writes can pose as the reason. The
sentences are listed once, in the user guide (see "Why it asks" in
[the JetBrains guide](../../user/acp-jetbrains.md#approvals)). A `rule` cause names the label of
every rule that asked, each in a code span, so a label that holds a backtick or a line break
cannot break the line. `evaluation_error` is the one code the service sets itself: the engine
never does.

The sentences of one ask make its block (`askGroup`), in this order: the sentences that say why a
diff is not shown, the causes in the order governance gave them, then the sentences that say a
line break was assumed. The block is text in markdown, in one of two forms:

- Lines: one sentence on each line, every line but the last ending with two spaces (a line break
  in markdown). One sentence is that sentence alone, and the `rule` sentence names its rules
  inline, separated by commas.
- Bulleted, when the `rule` cause has `LIST_FROM_LABELS` (5) labels or more: every sentence is a
  bullet, and the labels are sub-bullets under the `rule` bullet. No line ends with spaces.

The block is the first text of the ask's `content`, in the detail update and in the request, and
one paragraph of the chat line.

### The diff

An ask sends `content` in the detail update and in the request, the same in both. Its first item
is the text block of the sentences (see "Why it asks"). An ask for an edit sends diff blocks after
it; other kinds send none. A block is one the driver reported (`diffBlocks`, see
`drivers/EXTENDING.md`) or one the service builds from the file as it is when the ask is made (see
"The read"). The service reads for display only: nothing it reads reaches the agent, a log or what
governance decides. The agent's own text is passed on as reported, never trimmed, cut or limited
in size.

- `content` is the text block of the sentences, then the agent's title as a text block, labelled
  `Agent's description: <title>`, then one `diff` item (`path`, `oldText`, `newText`) per block,
  in order. The title block is there only when the ask has a block to send and the title has a
  character other than white space.
- An ask with no diff block to send has the text block of the sentences alone: no title block and
  no `diff` item. That covers every kind but an edit, an edit the driver reported no block for,
  and one whose blocks could not be shown (see "Why a diff is not shown").
- Each block is judged by its own path, resolved as the title does:
  - A block with old text, as a replace has (`''` included), is sent as the driver gave it, with
    the resolved path. It needs no lookup and no read.
  - A block with no old text on a URL path is not sent, and a sentence says the path is a URL.
  - An append block is read whatever the lookup says. Its old text is the last 5 lines of the file
    (`EXCERPT_LINES`), or the whole file when it has fewer. Its new text is those lines, then the
    join, then the agent's text. The join is the report's `appendJoin`: `afterNewline` when the old
    text ends in `\n`, `otherwise` when it does not. A driver that reports no join is shown with an
    assumed one (nothing before the text after a `\n`, else a `\n`), and a sentence says so. The
    agent's own diff blocks are never used for an append, because whether one holds the whole file
    or only the added text is not known.
  - Any other block with no old text, as an overwrite has, is judged by the lookup. A path found
    is read whole: the old text is the file (`''` for an empty file) and the new text is the
    agent's. A path missing is a create, sent with no old text. A path that could not be judged is
    not read and not sent, and a sentence says the file could not be read, with the lookup's error
    code.
  - When the old text cannot be shown (binary, too large, not readable or a URL) the block is not
    sent and a fixed sentence says why. The service never claims a new file for a file it could
    not judge. The ask still goes to the user, and a failed read never approves or denies.
- Each path is looked up once per ask, and each part of a file (whole or end) is read once, for
  the title and the blocks together. The lookups run together, then the reads run together. An
  abort does not wait for them, and no read starts after an abort.
- For Kiro, a replace shows the replaced part, a create shows the new content, an overwrite shows
  the file as it is against the new content, and an append shows the end of the file and the
  added text.

### The read

The read is the only place where the service opens a file, and it does so only to show the user
what an edit will change.

- **Only for an ask about an edit.** A call that governance approves or denies is never read.
  Nothing writes: a read changes neither the bytes nor the modification time of the file.
- **What it opens.** The file is opened read-only and without waiting, so a named pipe does not
  hold the turn. The service asks the open file what it is before it reads: a directory, a named
  pipe or a device such as `/dev/zero` is refused unread. A symbolic link is followed. The file
  is always closed.
- **How much.** At most `READ_CAP_BYTES` (262,144 bytes, 256 KiB), one named constant. The
  service asks for one byte more, to see a part that is one byte too large, and a file that keeps
  growing is cut at the limit. An append reads the end of the file only, so the size of the whole
  file does not matter: the cap and the binary check apply to the last 5 lines, and the text
  before them is never read. The agent's new text has no cap.
- **Text only.** A NUL byte or text that is not valid UTF-8 counts as binary. A byte order mark
  stays in the text. A line ends at `\n` only: `\r\n` is one end, and a lone `\r` is not. A file
  that ends in `\n` has no empty last line. A file in another encoding (CP1252, UTF-16) shows as
  binary unless its bytes happen to be valid UTF-8.
- **Failures.** A read that fails is reported by its system code only (`EACCES`), never by its
  message, and only when the code is a short upper-case name. A read that fails in any other way
  gives "could not be read" with no code.
- **Never logged.** File text reaches the client only. The read writes no log entry, and tests
  check that file text stays out of the service log.

### Why a diff is not shown

When the old text cannot be shown, one sentence says why. It is the first part of the block of
sentences (see "Why it asks"), so the chat line shows it after the title and before the causes,
and the card shows it first. The service writes the sentences, never the agent. With more than one
path in the ask, each sentence names its path in a code span, as in "Current content not shown for
`src/a.ts`: the file is binary." The number follows `READ_CAP_BYTES`.

- Binary:
  "Current content not shown: the file is binary."
- Too large, a whole file:
  "Current content not shown: the file is larger than 256 KiB."
- Too large, the end of an append:
  "Current content not shown: the end of the file is larger than 256 KiB."
- Could not be read, with a system code:
  "Current content not shown: the file could not be read (EACCES)."
- Could not be read, with no code:
  "Current content not shown: the file could not be read."
- A URL path:
  "Current content not shown: the path is a URL, which is not read."
- Join assumed (this one comes with the diff, not instead of it, and is the last part of the
  block, after the causes):
  "Line break assumed: the new text is shown on a new line, with no empty line before it. The agent
  may join it differently."

### The chat line

- The line is the title paragraph (`Approval needed: ` and the title in
  a code span). The block of sentences follows as one paragraph (see
  "Why it asks"). For an edit, each block to send follows as a
  paragraph with its path in a code span (line breaks in the path shown
  as `\n`), then a fenced block: `--- path`, the old text, `+++ path`
  and the new text. A block with no old text has only `+++ path` and
  the new text. The fence is one backtick longer than the longest run
  of backticks in the block, and at least three, so the text cannot
  close it. The text itself is not changed. A sentence holds only fixed
  words, the names of the rules in code spans, a system error code and,
  with several paths, a path in a code span.
- It is sent after the detail update and before the request, through the
  same place in the sink, so agent text that arrives meanwhile follows the
  request.
- It is service text, like `Changeover: sending ...`. It is not part of
  the driver's result text, so it is never read as a completion-block
  suggestion and never part of the `changeover_reply` excerpt. In a
  handoff turn it comes before the turn's own text and the stop line.
- A call a rule decides, a call reported after its turn ended or after the
  cancel, and the `ask()` helper send no line.

### Reject and ask why

A request made in a turn offers a third option after Allow and Reject: `explain`, shown as
"Reject and ask why" (`kind: reject_once`, like Reject). The permission answer carries only the
option the user chose, with no text, and a second prompt cannot go to the agent while a turn runs
(`TurnInProgressError`). So the answer cannot carry a reason, and the service asks the agent for
it in a follow-up after the turn.

- **When it is offered.** `runLoop` passes `offerExplain` to `runTurn`, which passes it to every
  ask of that turn. It is true while fewer than `MAX_FOLLOW_UPS` (3) follow-ups have gone in the
  run. The exported `ask()` helper has no turn and never offers it. An `explain` answer to a
  request that did not offer it is `invalid`.
- **What the answer does.** The call is denied as a Reject is: the card's outcome is `rejected`
  (status `failed`), and `governance_outcome` is written with `action: deny`, `answeredBy: user`
  and `reason: explain`. The call joins the turn's `refused` list with `explain: true`.
- **The follow-up.** When a turn ends normally and its `refused` list holds a call marked
  `explain`, `runLoop` does not decide the step. It sends `followUpPrompt` in the same session
  and runs another turn. The prompt names each marked call once, in the order asked, by the title
  `titleOf` makes (the kind in lower case, then the first path or the command, cleaned and cut at
  120 characters), each in a code span. No word of the agent's enters it. It is one paragraph,
  wrapped here. For one call:

  ```text
  You asked for approval of `<title>` and the user rejected it. Say exactly what you asked to
  do (the command, or the file and the change) and why, then ask again.
  ```

  For several calls: "You asked for approval of `a`, `b` and `c`, and the user rejected each of
  them. For each, say exactly what you asked to do (the command, or the file and the change) and
  why, then ask again." It asks for the action as well as the reason, because some asks reach the
  user with no file, diff or command shown.
- **How it shows.** As a paragraph of its own, sent through the sink before the follow-up turn
  runs. It is service text, but not a changeover: no `Changeover:` line, no `changeover_sent`
  entry and no change to `profileHop`. One suggested handoff plus its start counts as one profile
  change, as before.
- **The step waits.** The turn and its follow-up turns make one run. It ends at the first turn
  with no call marked `explain`, and the step is decided from that last turn alone. The
  completion block is read from its text only, so a suggestion in the original turn does not carry
  over. A typed or sent handoff or send is checked against the files as before, and `startedAt`
  is not moved. The gate reads the refused calls of every turn of the run, without the marked
  ones. The lists of the earlier turns are kept by reference, so a late call still joins. A plain
  Reject in the follow-up turn, and any other refused call of the original turn, stop the step
  with `call_refused`, and the files stay as they are.
- **The limit.** `runLoop` counts the follow-ups of the run in a local, so the count starts again
  with each prompt, and when a run ends. The turn after the third follow-up runs with
  `offerExplain` false, and its requests offer Allow and Reject only.
- **When none goes.** The checks that stop a step run first, so a cancel, an abnormal end and a
  failed delivery of the turn's text send none, and the pending step is dropped. A driver failure
  throws out of `runTurn`, so none goes either. A plain Reject sends none.
- **A failed delivery of the follow-up.** The loop stops with `failed`. The update sink drops
  every later send once a send has failed, so "Automatic changeover stopped." cannot reach the
  chat in that case.

### Failure handling

Anything but an explicit allow denies, and the session stays usable:

| Situation                            | Result                                           | Logged reason      |
|--------------------------------------|--------------------------------------------------|--------------------|
| User rejects                         | deny                                             | none               |
| User rejects and asks why            | deny; the call is marked for the follow-up       | `explain`          |
| IDE answers cancelled                | deny                                             | `cancelled`        |
| Answer missing or unrecognized       | deny                                             | `invalid_answer`   |
| Detail update, line or request fails | deny; no request follows a failed update or line | `ask_failed`       |
| Governance evaluation throws         | ask, with a `note`; deny if the ask fails        | `evaluation_error` |
| Tool call after the turn ended       | deny; not evaluated                              | `turn_ended`       |

There is no timeout and no retry. The IDE's error text is never logged.
A tool call reported after its turn ended is logged at info level with `answeredBy: failure`.

When governance throws, the ask has the cause `evaluation_error`, so its block holds "Governance
could not evaluate this action." as well as the `note`.

After a cancel, failures are part of the cancel:

| Situation                               | Result                  | Logged                                   |
| --------------------------------------- | ----------------------- | ---------------------------------------- |
| Driver throws after the abort           | `stopReason: cancelled` | `turn_cancelled` with `failureKind`      |
| Open ask ends after the abort           | deny                    | `governance_outcome`, reason `cancelled` |
| Ask fails or answer invalid after abort | deny                    | same, with `cause`                       |
| An update cannot be delivered           | turn carries on         | `update_delivery_failed`                 |
| `close` fails on disconnect             | sessions still released | `close_failed` with `failureKind`        |

An abort during the Create or Edit lookup ends the call as above, with nothing shown. An abort
after the detail update and before the chat line sends no line and no request.

### Outcome logging

After an ask or a failure the handler writes a `governance_outcome`
entry: `sessionId`, `callId`, `action`, `answeredBy` (`user`, `failure`
or `cancel`), and `reason` when there is one. It shares `sessionId` and
`callId` with the engine's `governance_decision` entry for the same
report. A report decided by a rule writes only the decision entry. "Reject and ask why"
writes the entry of a Reject plus `reason: explain`, and nothing else: the follow-up, its
titles and its text are not logged. The
title, the sentences, the diff, the chat line, the lookup and the read
write no entry: the title, the sentences, the names of the rules, the
command, the paths, the diff and the text of a file reach the client
only, beyond what governance logged before. The decision entry holds the
codes of the causes in its `reason` (see `governance-engine.md`), never
the sentences.

## Error model

The ACP `PromptResponse.stopReason` enum has no `error` value, so
mid-turn failures are surfaced as **JSON-RPC errors** (the SDK converts a
thrown error into an error response the client sees, without crashing the
server). The boundary owns a small error taxonomy with a
distinct `kind` on each, keeping outcomes actionable and resumable:

| Error                  | `kind`             | Notes                                  |
| ---------------------- | ------------------ | -------------------------------------- |
| `TurnInProgressError`  | `turn_in_progress` | Backpressure; `retryable: true`        |
| `ProviderQuotaError`   | `provider_quota`   | Quota / rate limit; resolve and retry  |
| `ProviderAuthError`    | `provider_auth`    | Re-login required; resolve and retry   |
| `SessionCollapseError` | `session_collapse` | Session expired / context overflow     |

`ProfileError` is a start-up error with no `kind`: the profile
names file is missing, cannot be read, or lists an alias twice. Its message
says which, and names the file.

`boundaryErrorKind(err)` maps quota/auth/collapse to their `kind`;
anything else is treated as generic `internal`. Transport,
malformed-message, unknown-method, and protocol-version errors are
handled by the SDK, not the boundary.

A model **refusal is not an error**: the turn returns `stopReason:
'refusal'` after a chat line (see "How a turn ends"). No secrets or raw
prompt text are written to logs.

## Known limits

- **One handoff file and one message file.** There is one `HANDOFF.md` and one `MESSAGE.md`
  per working folder. Two chats that run the automated changeover process at the same time
  share them.
- **The look-up and the read have no time limit.** The service looks the path up and then reads
  before it shows an edit ask. A file system that hangs holds the ask until the user cancels the
  turn.
- **The diff is the file when the ask is made.** The file can change before the agent writes. For
  an append the diff shows the end of the file only, joined as the driver reports.
- **The service reads any file the agent names in an edit ask that reaches the user.** It shows
  the text in the chat line and the diff. A symbolic link is followed, so a link to a file outside
  the workspace is read too. The agent never gets the text, a log never holds it, and the user
  sees it before answering.
- **UTF-8 text only.** A file in another encoding, such as CP1252 or UTF-16, shows as binary.
- **Kiro's join is the one seen on 2.22.0.** A newer Kiro may join an append differently, and the
  diff then differs from what the agent writes. Already today Kiro's own diff, shown after the
  approval, has one newline less than Kiro wrote; the service's diff is the true one.
- **The base of a relative path is the folder the service runs in.** If a driver ever takes the
  `cwd` of IntelliJ's own `session/new`, the base moves with it.
- **Side trips.** One at a time, with no limit on the moves inside it. A side-trip profile that
  is the main profile, or the profile that sent to it, shares that profile's status file name,
  because the trip reuses the workflow id. The parked agent process sits idle while the trip
  runs. Whether it survives a long trip has not been tested; if it does not, the return fails
  as a session collapse. Two live sessions of one driver at once have not been tested either.
- **Status files.** A profile has one status file per workflow, so the same profile running
  twice at once in one workflow shares it, and the later writer wins. Links are followed,
  including to files outside the workspace. Modification times are compared to the millisecond,
  so file-system clock grain at the start of a turn can matter.
- **Session id after an agent's own stop.** When the agent cancels a turn
  by itself, or ends it with a stop reason the driver does not know, the
  driver throws and the service never learns that turn's downstream
  session id. After a first turn (a reopened chat counts as a first
  turn), the next prompt starts a new agent session, so the conversation
  context is lost, and the old agent process stays up and idle until the
  chat disconnects. Later turns are not affected: the chat keeps the id
  from an earlier turn. The case is rare and has not been checked against
  a real agent. Planned fix: the error carries the session id and
  `prompt` links it before it rethrows.

## Logging

Logging is an injected `Logger` seam.
`createFileLogger` appends JSONL to `.workflow/work/acp.log` with
ordered, circular-safe serialization and error-cause chains, and falls
back to stderr. The backend is swappable behind the `Logger` interface.
Connection lifecycle (connect, disconnect, session mapping) and errors
(with context) are logged; secrets and raw prompt text are not.

### Log rule

The service log (`.workflow/work/acp.log`) may hold text from our own ACP
layer, such as start-up and configuration messages (the `reason` of
`driver_failed`, for example). Text from the provider or the agent never
goes in it; it goes in the diagnostic log. Neither log holds the user's
content: prompt text, the agent's reply text, tool titles, diffs or raw
tool input, with one exception: `changeover_reply` (see "Changeover step") holds a redacted
excerpt of the agent's reply text, for the five stops where it explains why a changeover did
not go on. The canary tests enforce this for the service log.

The shared writer passes every string value that contains a space or a
line break through `redact()`, in both logs. A string
with no space or line break (an id, a path, a name, a kind) is written
unchanged, including a 32-character hex session id that `redact()` alone
would replace. A secret stored alone as a whole field value is not caught;
this is accepted.

### Diagnostic log

`.workflow/work/acp-diagnostic.log` sits beside the service log. The entry
point creates it with `createDiagnosticLog`
before it builds the driver catalog, and the catalog hands it to every
driver. It is always on; no setting turns it off.

- One JSON line per failure, event `agent_failure`, level `error`. The file
  is created owner-only (`0600`; not checked on Windows).
- Capped at 1 MiB. When the next record would pass the cap, the file is
  renamed to `acp-diagnostic.log.1`, replacing any earlier copy. At most
  those two files exist. A record larger than the cap is written alone
  after the rename.
- At start-up the service logs the path once (`diagnostic_log_ready`, field
  `path`). If the file cannot be opened, the service still starts, logs one
  warning in the service log (`diagnostic_log_unavailable`, field `code`)
  and writes no records. A later write failure is logged once
  (`diagnostic_log_write_failed`, field `code`) and does not affect the
  turn. Nothing goes to stderr.
- A record is one JSON line. The fields are:

  | Field            | Meaning                                                 |
  | ---------------- | ------------------------------------------------------- |
  | `ts`             | When the record was written (ISO 8601)                  |
  | `level`          | Always `error`                                          |
  | `event`          | Always `agent_failure`                                  |
  | `kind`           | What failed; one of the kinds below                     |
  | `message`        | The error text the user saw, without the agent's output |
  | `driver`         | The driver's name                                       |
  | `pid`            | The agent's process id, when a process started          |
  | `agentSessionId` | The agent's session id, once the agent has named one    |
  | `exitCode`       | The exit code, when the agent exited with one           |
  | `signal`         | The signal, when a signal ended the agent               |
  | `tail`           | The last lines the agent printed, redacted              |
  | `model`          | The model the agent reports as selected, once known     |

- The kinds are the `AGENT_FAILURE_KIND` constants:

  | Kind               | Failure                                              |
  | ------------------ | ---------------------------------------------------- |
  | `exited`           | The agent exited or crashed                          |
  | `protocol`         | The agent broke the protocol or closed its output    |
  | `requestError`     | The agent answered a request with an error           |
  | `authRequired`     | The agent needs a login                              |
  | `setupTimeout`     | A start-up step did not answer in time               |
  | `notStarted`       | The command was not found or could not be started    |
  | `refused`          | The service refused the agent (a check or a setting) |
  | `modelUnavailable` | The agent does not offer the model (new session)     |
  | `handlerFailed`    | Handling a request from the agent failed             |
  | `cancelTimeout`    | The agent did not stop within the cancel deadline    |

- A record joins to the service log through `agent_session_linked` (IDE
  session id and agent session id) and `agent_process_ended` (pid and agent
  session id). A failure before the agent names a session joins by pid and
  time.

### Cancel logging

| Event                | Level | Fields                                           |
| -------------------- | ----- | ------------------------------------------------ |
| `cancel_requested`   | info  | `sessionId`; only when an active turn is aborted |
| `turn_cancelled`     | info  | `sessionId`; `failureKind` when the driver threw |
| `close_failed`       | warn  | `failureKind` only                               |

After an abort, `governance_outcome` is always `action: deny`,
`reason: cancelled`, at info level. `answeredBy` is `cancel` when the
call was refused at once or the ask itself failed or came back invalid,
and `user` for a late answer. `cause` (`ask_failed` or `invalid_answer`)
is added only when the ask itself failed.

`failureKind` is one of `provider_quota`, `provider_auth`,
`session_collapse`, `internal`. No prompt text, partial text, error
messages, diffs or titles appear in any of these entries.

`.workflow/work/acp.log` is transient runtime state and is not
version-controlled.
