/**
 * Governance config and decision types.
 *
 * The Governance Engine evaluates every AI command against a
 * declarative YAML config and produces a `Decision` consumed by the ACP
 * Service Boundary.
 */
import { AskDetails } from '../shared/types.js';
import type { ToolCallKind } from '../drivers/governed-driver.js';

/**
 * A single governance rule: an `action` plus at least one constraint.
 * Every constraint a rule names must match. A rule with only a `pattern`
 * governs shell commands (kind `execute`).
 */
export interface GovernanceRule {
   action:   GovernanceAction;
   pattern?: string;
   kind?:    ToolCallKind;
   path?:    string;
   files?:   string[];
}

export type GovernanceAction = 'approve' | 'deny' | 'ask';

/** Most-restrictive-wins ranking for reducing multiple decisions. */
export const RESTRICTIVENESS: Record<GovernanceAction, number> = { deny: 2, ask: 1, approve: 0 };

/** Kinds whose reports carry file paths: the only ones `path` and `files` can constrain. */
export const PATH_KINDS: readonly ToolCallKind[] = ['read', 'edit', 'delete', 'move', 'search'];

/** Parsed shape of the `governance:` YAML config. */
export interface GovernanceConfig {
   rules:    GovernanceRule[];
   default:  GovernanceAction;
}

/**
 * Why a call asks. Each code is one cause: `rule` (a rule says ask), `default` (no rule
 * covers it and the default is ask), `redirect`, `command_substitution`, `special_character`,
 * `unbalanced_quotes`, `variable_expansion`, `unparseable` (the engine could not split the
 * command), `parent_segment` (a path holds `..`) and `evaluation_error` (governance failed;
 * set by the service, never by the engine).
 */
export type ReasonCode =
   | 'rule' | 'default' | 'redirect' | 'command_substitution' | 'special_character'
   | 'unbalanced_quotes' | 'variable_expansion' | 'unparseable' | 'parent_segment'
   | 'evaluation_error';

/** One cause of an ask. A `rule` cause names the label of every rule that asked, each once. */
export type Cause = { code: 'rule'; labels: string[] } | { code: Exclude<ReasonCode, 'rule'> };

/**
 * The outcome of evaluating a command against the governance config.
 * `matchedRule` is the pattern that matched, or omitted when the
 * configured `default` action applied. `details` is populated for `ask`
 * decisions with the enriched payload the user must see before approving.
 */
export interface Decision {
   action:      GovernanceAction;
   matchedRule?: string;
   details?:    AskDetails;
   /** Why an `ask` asks: one or more causes, each code once. Set only when the action is `ask`. */
   causes?:     Cause[];
   /**
    * Why the result was forced: `missing_command`, `missing_paths` or `missing_details` (a `fetch`,
    * `other`, `think`, `read` or `search` call that would be asked but has no title).
    */
   reason?:     string;
}
