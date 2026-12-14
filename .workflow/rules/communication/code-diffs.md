# Code Diff Standards

## Project-Specific Extensions

Projects adopting Q‑TguDiilt should place stack-specific examples in:

```
.workflow/rules/communication/code-diffs-project.md
```

Examples may include:
- When to display code diffs
- How to display code diffs

---

## Change Documentation
- When describing changes to a persistent workflow artifact, always show a diff
- Use proper diff format with color highlighting for additions and deletions
- Include enough context lines to understand the change
- Show file paths in diff headers

## Diff Format
- Use markdown code blocks with `diff` language identifier
- Fence a diff with 4 backticks. The fence MUST be longer than any backtick run inside the
  diff, so use 5 or more when the diff holds a run of 4
- Mark lines with the unified markers: `+` for an added line, `-` for a removed line, a space
  for a context line
- Include line numbers when helpful for context
- One diff block per file. Hunks of one file stay together in that file's block
- Highlight the specific lines being modified

## Change Descriptions
- Explain the purpose of each change before showing the diff
- Keep explanations concise and focused on the "why"
- Show an inline diff for each persistent workflow artifact the profile changes, not just
  summaries
- A transient or system-owned file needs no inline diff
  (see workflow/agentic-confirmation.md, Exempt Files)