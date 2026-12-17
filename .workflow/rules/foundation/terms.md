# Terms (Glossary)
# Project-specific extensions belong in terms-project.md.

Workflow Artifact
: A user-visible project or workflow file whose creation or modification materially affects the workflow.

: **Includes - Persistent Workflow Artifacts**  
Files that represent long‑term project state and must be versioned.

***NOTE:* specific directory paths and file patterns MUST be defined by the project**
in `.workflow/rules/foundation/terms-project.md`

Persistent artifact categories:
- **Source Code** — all files containing executable application logic
- **Tests** — automated tests, fixtures, and test harnesses
- **Configuration** — versioned configuration required for build, test, or runtime
- **Infrastructure Source** — declarative or code‑defined infrastructure that must be preserved
- **Documentation** — versioned documentation that describes or governs the system
- **Rules Files** — workflow engine rules files
- **Prompt Files** — workflow engine prompt files
- **Shared Team Resources** — versioned assets required for team workflows

: **Includes - Transient Workflow Artifacts**  
Files that represent workflow state and must NOT be versioned.  
any file inside a Working Directory, except its structure markers

: **Excludes - System-Owned (Not Workflow Artifacts)**  
Internal plumbing and runtime files that are never treated as workflow artifacts.  
System-owned plumbing (workflow.log, auto-suspend state, internal metadata), temporary files, working files.

: **Invariant**  
All creation or modification of workflow artifacts requires explicit user confirmation.

Working Directory
: A directory that holds transient workflow state. Its contents are not versioned.
: Not the shell's current directory, and not the git working tree.
: **Engine Working Directories**
  - `.amazonq/work/` and subdirectories, including `current/`
  - `.amazonq/suspended/`
  - `.workflow/work/`
: Structure markers (`.gitignore`, `.gitkeep`, `README.md`) inside a Working Directory
  are Persistent Workflow Artifacts.
: Projects define additional Working Directories in `terms-project.md`.

Rules Files
: Files that control how the System behaves. `.amazonq/rules/` and `.workflow/rules/`

Prompt Files
: Saved Prompts that encode complex commands `.workflow/prompts/`

Context Capsule
: A structured emergent container for workflow state,
including intent, constraints, history, lineage, and profile roles.
: Enables suspend/resume, multi-step workflows, and continuity across outages.

Governed File
: A file whose contents directly affect workflow execution, workflow correctness, or workflow invariants.
: includes Rules Files, and Prompt Files

Changeover
: A governed workflow operation where one profile prepares control and
context for another profile. All changeovers follow the same invariant:
user-triggered, then written.  
Handoffs (linear) and Side Trips (parallel) are two types of changeovers.

Change
: A rule-facing categorization that groups the commands which *initiate* a Changeover.  
The Change category includes `@handoff` (linear) and `@send` (parallel).  
Rules referring to "Change" apply uniformly to both commands.

Begin
: A rule-facing categorization that groups the commands which *activate* a Changeover.  
The Begin category includes `@start` (linear) and `@receive` (parallel).  
Rules referring to "Begin" apply uniformly to both commands.

@Begin
: Alias of the rule-facing category **Begin**.
Formatted like a command for readability.

Handoff
: A workflow artifact that transfers control and context from one profile to another.
: Marks a state transition in the Main Thread.

Changeover File
: The file a Change command writes and a Begin command reads to transfer control and
context between profiles.
: `HANDOFF.md` (linear, written by `@handoff`, read by `@start`) or
`MESSAGE.md` (side trip, written by `@send`, read by `@receive`).
: Located in `.amazonq/work/current/`, a Working Directory, so it is a Transient
Workflow Artifact.
: Shape: `workflow/changeover-format.md`.

Status File
: A profile's record of its own state: `started`, `waiting`, `ready`, `sent` or `complete`.
: `.amazonq/work/status/<profile>-<workflowId>.json`, in a Working Directory, so it is
a Transient Workflow Artifact.
: Shape: `workflow/status-format.md`.

Thread
: An isolated workflow execution context with its own workflowId and state.

Main Thread
: The primary sequential execution path of a workflow cycle.

Side Trip
: A temporary, isolated workflow branch used for exploration or corrective action
without altering the Main Thread.

Origin
: The profile whose `@send` wrote the first message of a Side Trip, and so the profile the trip
returns to.
: A message written inside the trip names it in its `## Origin` field.
: Shape: `workflow/changeover-format.md`. Rules: `workflow/workflow-mechanics.md`.

Cycle
: A single governed pass through the workflow profile sequence  
A Cycle begins when a story enters the workflow and ends  
when Retrospective completes or the user closes the loop.

Workflow ID
: A unique identifier assigned at workflow start.
: Used to correlate artifacts, logs, suspends, resumes, and checkpoints.

Profile Contract
: A formal specification of a profile’s identity, responsibilities, and boundaries.
: Ensures predictable, governed behavior.

Override Grammar
: A formal syntax (`Override:`) used to intentionally break or modify rules.
: Ensures deviations are explicit, grep-able, and auditable.

Command (Rule Category)
: An on-demand operational routine in `.workflow/rules/commands/`.
: Triggered by `process @_commandName` in already-loaded rules.
: Never loaded at profile activation. Deferred execution only.

Governance Density
: The ratio of actionable rules to token cost.
: Used during rule change validation and diagnostic prompts.

Inquiry Mode
: A workflow safety state that suppresses command processing.
: Activated by `@inquiry`. Allows questions without state changes.
