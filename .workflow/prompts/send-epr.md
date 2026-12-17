---
name: send-epr
version: 1.2.0
description: "Side trip version of `@epr`."
arguments: [input]
argument-hint: "[extra context]"
---
Read `.workflow/prompts/send-template.md` for the message structure, the steps and the
failure path.

Generate message content for Enforcer.

Use these values:
- To: Enforcer
- Task: Review current work for rule compliance.
  Does this follow all rules (formatting, architecture, testing)?
- Additional context: {{input}}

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
