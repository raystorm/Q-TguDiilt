---
name: send
version: 1.2.0
description: "Create a side trip message for parallel or isolated work."
arguments: [to, task]
argument-hint: "[profile] [task]"
---
Read `.workflow/prompts/send-template.md` for the message structure, the steps and the
failure path.

Resolve `{{to}}` as a profile (canonical name or alias, ignoring case) first.

Generate message content for {{to}}.

Use these values:
- To: {{to}}
- Task: {{task}}

Do not change your current profile.
Stay as the profile you are.
Do not switch to the recipient profile.
Wait for user action.

---

## Error Handling

**Profile not found:**
- List available profiles from _PROFILES.md
- Suggest correct spelling or alias

**File not found:**
- Report missing file path
- Continue with available files
- Warn user about incomplete rule set

