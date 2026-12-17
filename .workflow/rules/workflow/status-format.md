# Status File Format

Single canonical format for profile status files. Other rules point here and
do not repeat it.

## Location

- Folder: `.amazonq/work/status/`. Create it if missing.
- Marker: the folder holds an empty `.gitkeep`. Never delete it.
- File: `<profile>-<workflowId>.json`, one per profile instance.
  `<profile>` is the canonical profile name.
- A status file is a Transient Workflow Artifact: no confirmation, no classification
  block, no `git add`.
- Do NOT log status file writes.

## Canonical Shape

```json
{
  "schema": 1,
  "profile": "[Profile]",
  "workflowId": "[wf-kebab-case-id]",
  "status": "[status]",
  "next": {
    "command": "[command]",
    "to": "[Profile]"
  }
}
```

## Field Definitions

| Field        | Required    | Description                                       |
| ------------ | ----------- | ------------------------------------------------- |
| schema       | Yes         | Always `1`                                        |
| profile      | Yes         | Canonical profile name                            |
| workflowId   | Yes         | Resolved as `workflow/logging.md` resolves it     |
| status       | Yes         | One of the Status Values                          |
| next         | By status   | Object. Present or omitted, as Status Values says |
| next.command | With `next` | `handoff` or `send`                               |
| next.to      | With `next` | Canonical profile name of the target              |

- The file carries data only: a profile name, never a command line or a path.
- No timestamp. Freshness is the file's modification time.
- Write the whole file on each write. Write only your own file.

## Status Values

| Status   | Meaning                                            | `next` field                  |
| -------- | -------------------------------------------------- | ----------------------------- |
| started  | Activated and working                              | Omitted                       |
| waiting  | Blocked on the user                                | Omitted                       |
| ready    | Work done, Changeover not created yet              | Present: `handoff` or `send`  |
| sent     | Side trip message written and all its steps done   | Present: `send` to the target |
| complete | Changeover created and all its steps done, or none | Kept from `ready`, or omitted |

- In a `@handoff` turn, `complete` is the last write. Nothing
  is written after it.
- In a `@send` turn, `sent` is the last write, made only after every step is done (see
  `send-template.md`). Nothing is written after it. The sender keeps `sent` until its next write.
- `next` omitted on `started` or `waiting`: no next step is known yet.
- `next` omitted on `complete`: nothing follows, and the user closes the tab.
- `ready` is written immediately before the completion message.
- `complete` is written only after the `@handoff` turn's every step is done (see `handoff.md`).

## When to Write

| Event                                                         | Write                      |
| ------------------------------------------------------------- | -------------------------- |
| Activation (`@as`, `@start`, `@receive`), before task work    | `started`; `next` omitted  |
| Turn asks for review, confirmation, a decision or information | `waiting`; `next` omitted  |
| Work done, just before the completion message                 | `ready`; `next` present    |
| `@handoff`: every step done (see `handoff.md`), last write    | `complete`; `next` kept    |
| `@handoff`: a step failed or was refused                      | `waiting`; `next` omitted  |
| `@send`: every step done (see `send-template.md`), last write | `sent`; `next` present     |
| `@send`: a step failed or was refused                         | `waiting`; `next` omitted  |
| Completion message is "close this tab"                        | `complete`; `next` omitted |

## Constraints

- With `@as` and no task, the workflowId is unknown until the user's first message.
  Write `started` once it is resolved.
- A changeover file that fails verification: write `waiting` with no `next`
  (see `handoff.md` and `send-template.md`).
- A status write that fails or is declined does not stop the work. Tell the user
  in one line and do not retry.

## Handoff Sweep

The Handoff Sweep is step 3 of the `@handoff` turn (see `handoff.md`):

1. Read each other file in the folder whose name ends with `-<workflowId>.json`.
2. Delete it **only** when its `status` is `complete`.
3. Leave `ready` files untouched.
4. Leave `started`, `waiting` and `sent` files untouched.
5. Leave unreadable files.
6. Never touch files of other workflows.
