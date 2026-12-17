---
name: send-template
version: 1.2.0
description: "Template for the side-trip message that send and send-epr write."
user-invocable: false
---
# Send Message Template

## Format

Follow the canonical changeover shape defined in
`.workflow/rules/workflow/changeover-format.md`.

## Steps in order

1. Write `.amazonq/work/current/MESSAGE.md`. Delete nothing in that folder.
2. Verify it by reading the exact path (`Handoff Write Verification` in
   `.workflow/rules/workflow/workflow-mechanics.md`).
3. Log `message_sent` once, with the timestamp method. The line carries
   `actor` (the sending profile) and `context: { sourceProfile, targetProfile }`
   with canonical names.
4. Update the auto-suspend file (`auto-suspend.md`, on `message_sent`) when the
   profile has one.
5. Write the status file: `sent`, with `next` `{ command: send, to: <Target> }`.
   This is the last write.
6. Display: "---\n**Next**: Open new tab and run `@receive`"

## Failure path

If step 1 to 5 fails or is refused, stop at that step.
Do not do the later steps, and do not log `message_sent` when step 1 or 2 failed.
Write `waiting` with no `next`. Show no **Next** line.
Show one line that names the step and says "Run `@send to=<Target>` to try again."

A write that failed with an error keeps the two retries of `Handoff Write Verification`.
A refused call is not retried in the same turn.

## After Writing

Do not change your current profile.
Do not clean up work directory.
