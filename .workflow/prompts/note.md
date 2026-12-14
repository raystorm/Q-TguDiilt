---
name: note
version: 1.2.0
description: "Append a human insight to the workflow log."
arguments: [input]
argument-hint: "[observation]"
---
Extract the observation text from the user's message.
Observation text: {{input}}
Each non-empty line of the observation text is one note.

Read `.amazonq/workflow.log` to find the most recent workflowId.
If the log doesn't exist or is empty,
generate a new workflowId using format: `wf-` + [kebab-case-current-task].

Append to `.amazonq/workflow.log` in JSONL format, one entry per note, in one append:

```json
{
  "type": "event",
  "workflowId": "[current-or-new-workflow-id]",
  "timestamp": "[current-iso-timestamp]",
  "source": "user",
  "actor": "user",
  "eventType": "user_note",
  "what": "[text of the note]",
  "why": "User-logged insight"
}
```

Read and follow `.workflow/rules/workflow/timestamp-method.md`
to generate the timestamp.

Use the generated timestamp in the log entry.

A note is a log entry and nothing else. Do not act on it, do not offer to draft or fix anything
from it, and do not count it as an answer or an approval.

Respond for each note: "Note logged: [text]"
