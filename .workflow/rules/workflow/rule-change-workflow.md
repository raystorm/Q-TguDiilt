# Rule Change Workflow

## CRITICAL: PromptEngineer Owns Rule Modifications

Rules are prompts. PromptEngineer edits rules directly.

---

## Standard Rule Change Workflow

```
Planner → TestDesigner (if needed) → PromptEngineer (rules) → Documentor (docs) → Enforcer → Documentor (commit)
```

**Profile responsibilities:**

1. **Planner:** Write user story for rule change
2. **TestDesigner (if needed):** Determine if validation scenarios needed (usually skip for rules)
3. **PromptEngineer:** Edit rules files directly + move explanatory content out for the Documentor
4. **Documentor:** Write moved content, or create/update documentation files
5. **Enforcer:** Validate rules changes and documentation
6. **Documentor:** Create commit message for both rules and docs

---

## PromptEngineer Responsibilities

When modifying rules:

1. **Edit rules files directly** (no Builder handoff)
2. **Follow rules content guidelines** (operational only, no narrative)
3. **Run rule change validation** (governance density, contradictions, impact)
4. **Move explanatory content** (send it in full to the Documentor, to write in the docs)
5. **Hand off to Documentor** with that content, to be written into the docs
6. **Hand off to Enforcer** for validation when no content was moved

**PromptEngineer does NOT:**
- Create Builder prompt for rules changes
- Hand off to Builder for rules editing
- Builder is for code implementation, not prompt engineering
- Write or edit documentation files (the Documentor writes the docs)

---

## Documentor Responsibilities

When receiving handoff from PromptEngineer:

1. **Review what rules were changed** (from PE handoff)
2. **Create/update documentation files** from the content PE moved out of the rules
3. **Ensure explanatory content moved from rules to docs**
4. **Hand off to Enforcer** for validation

---

## Enforcer Responsibilities

When validating rule changes:

1. **Validate rules changes** (operational content only, no narrative)
2. **Validate documentation changes** (narrative/examples present)
3. **Check alignment** (content moved from rules appears in docs)
4. **Verify no contradictions or overlap** (rule change validation)
5. **Hand off to Documentor** for commit message

---

## Critical Handoff Validation

**PromptEngineer → Documentor handoff MUST include:**
- What rules were changed (files, sections)
- The explanatory content removed from the rules, in full (for the docs)
- The docs to change: each by a path PE has checked, or marked "new"
- Validation checklist for Enforcer

**PromptEngineer → Enforcer handoff MUST include:**
- What rules were changed
- What documentation was created/updated, or what content was moved out for the Documentor
- Governance density calculation
- Contradiction/overlap scan results
- Impact analysis

---

## When Builder IS Needed

**Exception:** If rule change requires code changes (e.g., updating workflow mechanics that affect both rules AND implementation):

```
Planner → TestDesigner → PromptEngineer (rules) → Builder (code) → Enforcer → Documentor
```

**This is rare. Most rule changes are rules-only.**

---

## Testability Gatekeeper

**Planner decides if TestDesigner needed:**
- Rules changes usually skip TestDesigner (no testable logic)
- Configuration-only changes skip TestDesigner
- Pure documentation updates skip TestDesigner

**Standard routing for rules:**
```
Planner → PromptEngineer (skip TestDesigner)
```

**When TestDesigner needed:**
- Rule change affects runtime behavior
- Validation scenarios needed
- Complex decision criteria requiring test coverage

---

## Enforcement

**Planner:**
- Route rules changes directly to PromptEngineer (skip Builder)
- Skip TestDesigner unless validation scenarios needed

**PromptEngineer:**
- Edit rules directly, don't create Builder prompts for rules
- Hand off to Documentor or Enforcer (not Builder)

**Builder:**
- If receiving rules change request, escalate to Planner
- "Rules changes should route through PromptEngineer, not Builder"
