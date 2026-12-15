import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
   createGovernanceEngine, evaluateCommand, evaluateToolCall, loadGovernanceConfig,
   splitCommandSegments,
} from '../engine.js';
import type { ToolCallKind, ToolCallReport } from '../../drivers/governed-driver.js';
import type {
   Decision, GovernanceAction, GovernanceConfig, GovernanceRule, ReasonCode,
} from '../types.js';
import { readCases } from './command-cases/cases.js';

/**
 * Why a call asks. An ask carries one or more causes, each one of ten codes and each named
 * once; the log's `reason` holds the codes. A test reads the causes of a decision through
 * `causesOf`. The decisions themselves (approve, deny, ask) are pinned by the other
 * governance tests.
 */
const HERE    = dirname(fileURLToPath(import.meta.url));
const SHIPPED = loadGovernanceConfig(join(HERE, '..', 'config.yaml'));
const IDS     = { sessionId: 'acp-sess-1', callId: 1 };

const NO_RULES:    GovernanceConfig = { rules: [], default: 'ask' };
const APPROVE_ALL: GovernanceConfig = {
   rules: [{ pattern: '*', action: 'approve' }], default: 'approve',
};

const APPROVED: GovernanceRule[] = [
   { pattern: 'ls *',   action: 'approve' },
   { pattern: 'cat *',  action: 'approve' },
   { pattern: 'echo *', action: 'approve' },
];
const GIT_PUSH: GovernanceRule = { pattern: 'git push *', action: 'ask' };
const GIT_RULES: GovernanceRule[] = [
   { pattern: 'ls *',         action: 'approve' },
   GIT_PUSH,
   { pattern: 'git commit *', action: 'ask'     },
   { pattern: 'rm *',         action: 'deny'    },
];

const EDIT_P:    GovernanceRule = { kind: 'edit', path: '/p',    action: 'ask'     };
const EDIT_R:    GovernanceRule = { kind: 'edit', path: '/r',    action: 'ask'     };
const EDIT_OK:   GovernanceRule = { kind: 'edit', path: '/ok',   action: 'approve' };
const EDIT_DEAD: GovernanceRule = { kind: 'edit', path: '/dead', action: 'deny'    };
const LABEL_P = '#1 kind=edit path=/p';
const LABEL_R = '#2 kind=edit path=/r';

/** The order of causes: the failing checks, then rule, default, parent segment, then redirect. */
const RANK: Record<ReasonCode, number> = {
   command_substitution: 0, special_character: 1, unbalanced_quotes: 2,
   variable_expansion: 3, unparseable: 4,
   rule: 5, default: 5, parent_segment: 5, redirect: 6, evaluation_error: 7,
};

function rep(kind: ToolCallKind, extra: Partial<ToolCallReport> = {}): ToolCallReport {
   return { kind, title: 'agent supplied title', ...extra };
}

/** How a test reads a `rule` cause: the code and its labels. */
function byRule(...labels: string[]): string { return `rule${JSON.stringify(labels)}`; }

/** What a test reads from a decision: the codes of its causes in order, `rule` with labels. */
function causesOf(decision: Decision): string[] {
   return (decision.causes ?? []).map(
      cause => 'rule' === cause.code ? byRule(...cause.labels) : cause.code,
   );
}

/** The decision of a command through both entries: the command itself and an `execute` report. */
function bothWays(config: GovernanceConfig, command: string): Decision[] {
   return [evaluateCommand(config, command), evaluateToolCall(config, rep('execute', { command }))];
}

/** Both entries ask for `command` under `config`, and name exactly `causes`. */
function expectAsk(config: GovernanceConfig, command: string, causes: string[]): void {
   for (const decision of bothWays(config, command)) {
      expect(decision.action).toBe('ask');
      expect(causesOf(decision)).toEqual(causes);
   }
}

type CommandRow = [
   command: string, rules: GovernanceRule[], fallback: GovernanceAction, causes: string[],
];
type ToolRow = [
   name: string, report: ToolCallReport, rules: GovernanceRule[], fallback: GovernanceAction,
   causes: string[],
];
type CodesRow = [command: string, codes: ReasonCode[]];

const ONE_CAUSE: CommandRow[] = [
   ['git push origin main', [GIT_PUSH], 'ask', [byRule('git push *')]],
   ['foo',                  [],         'ask', ['default']],
   ['echo hi > /tmp/x',     APPROVED,   'ask', ['redirect']],
   ['echo hi >> f',         APPROVED,   'ask', ['redirect']],
   ['cat < in',             APPROVED,   'ask', ['redirect']],
   ['ls 2>&1',              APPROVED,   'ask', ['redirect']],
   ['cat <<< hi',           APPROVED,   'ask', ['redirect']],
   ['> out',                [],         'ask', ['redirect']],
   ['echo $(date)',         APPROVED,   'ask', ['command_substitution']],
   ['echo `date`',          APPROVED,   'ask', ['command_substitution']],
   ['ls # c',               APPROVED,   'ask', ['special_character']],
   ['ls\t-la',              APPROVED,   'ask', ['special_character']],
   ['ls\nrm x',             APPROVED,   'ask', ['special_character']],
   ['ls\r',                 APPROVED,   'ask', ['special_character']],
   ["echo 'a#b'",           APPROVED,   'ask', ['special_character']],
   ['echo "abc',            APPROVED,   'ask', ['unbalanced_quotes']],
   ["echo 'abc",            APPROVED,   'ask', ['unbalanced_quotes']],
   ['echo $HOME',           APPROVED,   'ask', ['variable_expansion']],
   ['echo ${X}',            APPROVED,   'ask', ['variable_expansion']],
   ['echo $1',              APPROVED,   'ask', ['variable_expansion']],
   ['echo "$HOME"',         APPROVED,   'ask', ['variable_expansion']],
   ['&& ls',                APPROVED,   'ask', ['unparseable']],
   ['ls &&',                APPROVED,   'ask', ['unparseable']],
   ['ls ||',                APPROVED,   'ask', ['unparseable']],
   ['| ls',                 APPROVED,   'ask', ['unparseable']],
   ['ls |',                 APPROVED,   'ask', ['unparseable']],
   ['; ls',                 APPROVED,   'ask', ['unparseable']],
   ['()',                   [],         'ask', ['unparseable']],
];

const ONE_PATH_CAUSE: ToolRow[] = [
   ['an edit under an asking rule', rep('edit', { paths: ['/p/a.ts'] }), [EDIT_P], 'ask',
      [byRule(LABEL_P)]],
   ['an edit with no rule', rep('edit', { paths: ['/p/a.ts'] }), [], 'ask', ['default']],
   ['a delete', rep('delete', { paths: ['/p/a.ts'] }), [], 'ask', ['default']],
   ['a move', rep('move', { paths: ['/p/a.ts', '/p/b.ts'] }), [], 'ask', ['default']],
   ['a fetch', rep('fetch'), [], 'ask', ['default']],
   ['an other call', rep('other'), [], 'ask', ['default']],
   ['a think call', rep('think'), [], 'ask', ['default']],
   ['a read', rep('read', { paths: ['/p/a.ts'] }), [], 'ask', ['default']],
   ['a search', rep('search'), [], 'ask', ['default']],
   ['a fetch under an asking rule', rep('fetch'), [{ kind: 'fetch', action: 'ask' }], 'ask',
      [byRule('#1 kind=fetch')]],
   ['a ".." path under an approving rule', rep('edit', { paths: ['/p/../a.ts'] }),
      [{ kind: 'edit', action: 'approve' }], 'ask', ['parent_segment']],
   ['a ".." path under default approve', rep('edit', { paths: ['/p/../a.ts'] }), [], 'approve',
      ['parent_segment']],
   ['a ".." path under an asking rule', rep('edit', { paths: ['/p/../a.ts'] }),
      [{ kind: 'edit', action: 'ask' }], 'ask', [byRule('#1 kind=edit')]],
];

/** A command with one failing check, and its code. */
const ONE_CHECK: CodesRow[] = [
   ['echo $(date)', ['command_substitution']],
   ['ls # c',       ['special_character']],
   ['echo "abc',    ['unbalanced_quotes']],
   ['echo $HOME',   ['variable_expansion']],
   ['&& ls',        ['unparseable']],
   ['ls &&',        ['unparseable']],
];

/** A command with several failing checks, and the codes in the order of the checks. */
const SEVERAL_CHECKS: CodesRow[] = [
   ['echo $(date) # c',      ['command_substitution', 'special_character']],
   ['echo "a # b',           ['special_character', 'unbalanced_quotes']],
   ['echo "$X',              ['unbalanced_quotes', 'variable_expansion']],
   ['echo $X $(date)',       ['command_substitution', 'variable_expansion']],
   ['echo $X # c &&',        ['special_character', 'variable_expansion']],
   ['echo $X &&',            ['variable_expansion', 'unparseable']],
   ['echo "abc &&',          ['unbalanced_quotes', 'unparseable']],
   ['echo $(date) &&',       ['command_substitution', 'unparseable']],
   ['echo $(date) # a "b',
      ['command_substitution', 'special_character', 'unbalanced_quotes']],
   ['echo $(date) # "$X &&',
      ['command_substitution', 'special_character', 'unbalanced_quotes', 'variable_expansion']],
   ['echo\t$(date) "$X &&',
      ['command_substitution', 'special_character', 'unbalanced_quotes', 'variable_expansion',
         'unparseable']],
   ['echo $(a) $(b)',        ['command_substitution']],
   ['echo $A $B',            ['variable_expansion']],
   ['ls #a #b',              ['special_character']],
];

/** A failing check with a redirect: the redirect is named last, and only when the parse worked. */
const CHECK_AND_REDIRECT: CodesRow[] = [
   ['echo $(date) > out',  ['command_substitution', 'redirect']],
   ['echo `date` > out',   ['command_substitution', 'redirect']],
   ['echo $X > out',       ['variable_expansion', 'redirect']],
   ['cat < in $X',         ['variable_expansion', 'redirect']],
   ['echo "a > b',         ['unbalanced_quotes', 'redirect']],
   ['ls # c > out',        ['special_character']],
   ['ls $X > out &&',      ['variable_expansion', 'unparseable']],
];

const SEGMENT_CAUSES: CommandRow[] = [
   ['ls && git push',          GIT_RULES, 'ask', [byRule('git push *')]],
   ['foo && bar',              GIT_RULES, 'ask', ['default']],
   ['git push && foo',         GIT_RULES, 'ask', [byRule('git push *'), 'default']],
   ['foo && git push',         GIT_RULES, 'ask', ['default', byRule('git push *')]],
   ['git push && git commit',  GIT_RULES, 'ask', [byRule('git push *', 'git commit *')]],
   ['git push && foo && git commit', GIT_RULES, 'ask',
      [byRule('git push *', 'git commit *'), 'default']],
   ['git push && git push',    GIT_RULES, 'ask', [byRule('git push *')]],
   ['foo && bar && foo',       GIT_RULES, 'ask', ['default']],
];

const REDIRECT_CAUSES: CommandRow[] = [
   ['git push > out',         GIT_RULES, 'ask', [byRule('git push *'), 'redirect']],
   ['foo > out',              GIT_RULES, 'ask', ['default', 'redirect']],
   ['ls > out',               GIT_RULES, 'ask', ['redirect']],
   ['foo && git push > out',  GIT_RULES, 'ask', ['default', byRule('git push *'), 'redirect']],
   ['ls > out && foo',        GIT_RULES, 'ask', ['default', 'redirect']],
   ['git push > a > b',       GIT_RULES, 'ask', [byRule('git push *'), 'redirect']],
   ['foo > out',              [{ pattern: 'foo', action: 'approve' }], 'approve', ['redirect']],
];

type PathRow = [paths: string[], rules: GovernanceRule[], causes: string[]];

const PATH_CAUSES: PathRow[] = [
   [['/p/a.ts', '/q/b.ts'],     [EDIT_P],          [byRule(LABEL_P), 'default']],
   [['/q/b.ts', '/p/a.ts'],     [EDIT_P],          ['default', byRule(LABEL_P)]],
   [['/p/a.ts', '/p/b.ts'],     [EDIT_P],          [byRule(LABEL_P)]],
   [['/p/a.ts', '/r/c.ts'],     [EDIT_P, EDIT_R],  [byRule(LABEL_P, LABEL_R)]],
   [['/p/a.ts', '/ok/b.ts'],    [EDIT_P, EDIT_OK], [byRule(LABEL_P)]],
   [['/ok/../a.ts', '/p/a.ts'], [EDIT_P, EDIT_OK], ['parent_segment', byRule(LABEL_P)]],
];

describe('an ask names its cause', () => {
   it.each(ONE_CAUSE)(
      '[H] the command %j asks, and names one cause',
      (command, rules, fallback, causes) => {
         expectAsk({ rules, default: fallback }, command, causes);
      },
   );

   it.each(["echo '$HOME'", 'echo \\$HOME', 'ls ;', 'ls &'])(
      '%j is approved, with no cause',
      command => {
         for (const decision of bothWays({ rules: APPROVED, default: 'ask' }, command)) {
            expect(decision.action).toBe('approve');
            expect(decision.causes).toBeUndefined();
         }
      },
   );

   it.each(ONE_PATH_CAUSE)(
      '[H] %s asks, and names one cause',
      (_name, report, rules, fallback, causes) => {
         const decision = evaluateToolCall({ rules, default: fallback }, report);
         expect(decision.action).toBe('ask');
         expect(causesOf(decision)).toEqual(causes);
      },
   );

   it('a path that a rule denies is a deny with no cause', () => {
      const config: GovernanceConfig = { rules: [{ path: '/p', action: 'deny' }], default: 'ask' };
      const decision = evaluateToolCall(config, rep('edit', { paths: ['/p/../p/a.ts'] }));
      expect(decision.action).toBe('deny');
      expect(decision.causes).toBeUndefined();
   });
});

describe('several failing checks', () => {
   it.each(SEVERAL_CHECKS)('[H] %j names each failing check once, in order', (command, codes) => {
      expectAsk(NO_RULES, command, codes);
   });

   it.each(CHECK_AND_REDIRECT)(
      '[H] %j names the redirect last, when the parse found one',
      (command, codes) => { expectAsk(NO_RULES, command, codes); },
   );
});

describe('the config cannot make a failed check approve', () => {
   it.each([...SEVERAL_CHECKS, ...CHECK_AND_REDIRECT])(
      '[H] %j asks under default approve with a rule that approves everything',
      (command, codes) => { expectAsk(APPROVE_ALL, command, codes); },
   );
});

describe('several segments', () => {
   it.each(SEGMENT_CAUSES)(
      '[H] %j names each segment that asks',
      (command, rules, fallback, causes) => {
         expectAsk({ rules, default: fallback }, command, causes);
      },
   );

   it.each(REDIRECT_CAUSES)(
      '[H] %j names the redirect after the segments',
      (command, rules, fallback, causes) => {
         expectAsk({ rules, default: fallback }, command, causes);
      },
   );

   it.each([
      ['ls', 'approve'], ['ls && ls', 'approve'], ['ls && rm x', 'deny'],
      ['git push && rm x', 'deny'], ['rm x > out', 'deny'],
   ])('[H] %j is %s, with no cause', (command, action) => {
      for (const decision of bothWays({ rules: GIT_RULES, default: 'ask' }, command)) {
         expect(decision.action).toBe(action);
         expect(decision.causes).toBeUndefined();
      }
   });

   it.each([5, 6])('the rule cause holds every label of %i segments, once, in order', count => {
      const names = Array.from({ length: count }, (_unused, index) => `tool${index + 1}`);
      const rules = names.map((name): GovernanceRule => ({ pattern: `${name} *`, action: 'ask' }));
      const line  = names.map(name => `${name} x`).join(' && ');
      const decision = evaluateCommand({ rules, default: 'ask' }, line);
      expect(causesOf(decision)).toEqual([byRule(...names.map(name => `${name} *`))]);
   });
});

describe('a tool call with several paths', () => {
   it.each(PATH_CAUSES)(
      '[H] the paths %j name the cause of every path that asks',
      (paths, rules, causes) => {
         const decision = evaluateToolCall({ rules, default: 'ask' }, rep('edit', { paths }));
         expect(decision.action).toBe('ask');
         expect(causesOf(decision)).toEqual(causes);
      },
   );

   it.each(['delete', 'move'] as const)('[H] a %s of two paths names the cause of each', kind => {
      const rules    = [{ kind, path: '/p', action: 'ask' } as const];
      const report   = rep(kind, { paths: ['/p/a.ts', '/q/b.ts'] });
      const decision = evaluateToolCall({ rules, default: 'ask' }, report);
      expect(causesOf(decision)).toEqual([byRule(`#1 kind=${kind} path=/p`), 'default']);
   });

   it('[H] a path that a rule denies makes the call a deny with no cause', () => {
      const report   = rep('edit', { paths: ['/p/a.ts', '/dead/y.ts'] });
      const decision = evaluateToolCall({ rules: [EDIT_P, EDIT_DEAD], default: 'ask' }, report);
      expect(decision.action).toBe('deny');
      expect(decision.causes).toBeUndefined();
   });
});

describe('every ask of the corpora has its causes', () => {
   const FILES = [
      'c1-controls.txt', 'c2-operators.txt', 'c3-unparseable.txt', 'c4-option-abuse.txt',
      'c5-boundaries.txt', 'c6-odd-characters.txt', 'c7-expansion.txt', 'c8-destructive.txt',
   ];

   /** What is wrong with the causes of the shipped config's decision for `command`. */
   function problemsWith(command: string): string[] {
      const decision = evaluateCommand(SHIPPED, command);
      const label    = (problem: string) => `${problem}: ${JSON.stringify(command)}`;
      if ('ask' !== decision.action) {
         return undefined === decision.causes ? [] : [label(`${decision.action} has causes`)];
      }
      const codes = (decision.causes ?? []).map(cause => cause.code);
      const ranks = codes.map(code => RANK[code]);
      const problems: string[] = [];
      if (0 === codes.length)                   { problems.push('no cause'); }
      if (new Set(codes).size !== codes.length) { problems.push('a cause twice'); }
      if (codes.some(code => !Object.hasOwn(RANK, code))) {
         problems.push('a code outside the ten');
      }
      if (ranks.some((rank, index) => 0 < index && rank < ranks[index - 1])) {
         problems.push('causes out of order');
      }
      return problems.map(label);
   }

   it.each(FILES)('[H] %s: an ask has causes from the ten, once each, in order', file => {
      const cases = readCases(file, 'c4-option-abuse.txt' === file);
      expect(0 < cases.length).toBe(true);
      expect(cases.flatMap(({ text }) => problemsWith(text))).toEqual([]);
   });
});

describe('a forced deny', () => {
   it.each<[string, ToolCallReport, string]>([
      ['a missing command', rep('execute'),                'missing_command'],
      ['missing paths',     rep('edit', { paths: [] }),    'missing_paths'],
      ['a missing title',   rep('fetch', { title: '  ' }), 'missing_details'],
   ])('keeps its code and has no cause (%s)', (_name, report, reason) => {
      expect(evaluateToolCall(NO_RULES, report)).toEqual({ action: 'deny', reason });
   });
});

describe('splitCommandSegments', () => {
   it.each<[string, string[], boolean]>([
      ['ls',             ['ls'],             false],
      ['ls && git push', ['ls', 'git push'], false],
      ['ls *.ts | cat',  ['ls *.ts', 'cat'], false],
      ['echo hi > out',  ['echo hi'],        true],
      ['ls ;',           ['ls'],             false],
      ['ls &',           ['ls'],             false],
      ['(ls) && ls',     ['ls', 'ls'],       false],
      ["echo '$HOME'",   ['echo $HOME'],     false],
      ['> out',          [],                 true],
      ['()',             [],                 false],
   ])('splits %j into its segments, as before', (command, segments, hadRedirect) => {
      expect(splitCommandSegments(command)).toEqual({ segments, hadRedirect });
   });

   it.each(ONE_CHECK)('[H] %j is a failure with its code and no segments', (command, codes) => {
      expect(splitCommandSegments(command)).toEqual({ causes: codes });
   });

   it.each([...SEVERAL_CHECKS, ...CHECK_AND_REDIRECT])(
      '[H] %j is a failure with its codes in order and no segments',
      (command, codes) => { expect(splitCommandSegments(command)).toEqual({ causes: codes }); },
   );
});

describe('the log', () => {
   function engineWith(rules: GovernanceRule[], fallback: GovernanceAction) {
      const entries: Array<{ event: string; data: Record<string, unknown> }> = [];
      const log = (event: string, data: Record<string, unknown> = {}) => {
         entries.push({ event, data });
      };
      const logger    = { debug: log, info: log, warn: log, error: log };
      const engine    = createGovernanceEngine({ config: { rules, default: fallback }, logger });
      const decisions = () => entries.filter(entry => 'governance_decision' === entry.event);
      return { engine, decisions };
   }

   type ReasonRow = [
      name: string, report: ToolCallReport, rules: GovernanceRule[], reason: string | undefined,
   ];

   const APPROVE_EDITS: GovernanceRule[] = [{ kind: 'edit', action: 'approve' }];

   const REASONS: ReasonRow[] = [
      ['a rule asks', rep('execute', { command: 'git push origin main' }), GIT_RULES, 'rule'],
      ['the default asks', rep('execute', { command: 'foo' }), GIT_RULES, 'default'],
      ['a rule, the default and a redirect',
         rep('execute', { command: 'foo && git push > out' }), GIT_RULES,
         'default, rule, redirect'],
      ['two failing checks',
         rep('execute', { command: 'echo $(date) # c' }), GIT_RULES,
         'command_substitution, special_character'],
      ['a ".." path', rep('edit', { paths: ['/p/../a.ts'] }), APPROVE_EDITS, 'parent_segment'],
      ['two paths', rep('edit', { paths: ['/p/a.ts', '/q/b.ts'] }), [EDIT_P], 'rule, default'],
      ['an approve', rep('execute', { command: 'ls' }), GIT_RULES, undefined],
      ['a deny', rep('execute', { command: 'rm x' }), GIT_RULES, undefined],
      ['a missing command', rep('execute'), GIT_RULES, 'missing_command'],
   ];

   it.each(REASONS)('[H] the reason of an entry when %s', (_name, report, rules, reason) => {
      const { engine, decisions } = engineWith(rules, 'ask');
      engine.evaluateToolCall(report, IDS);
      const [entry] = decisions();
      expect(entry.data.reason).toBe(reason);
      const allowed = [
         'sessionId', 'callId', 'kind', 'action', 'command', 'paths', 'matchedRule', 'reason',
      ];
      expect(Object.keys(entry.data).filter(key => !allowed.includes(key))).toEqual([]);
   });

   it('[H] an entry holds the codes, and no sentence or label', () => {
      const { engine, decisions } = engineWith(GIT_RULES, 'ask');
      engine.evaluateToolCall(rep('execute', { command: 'git push && git commit' }), IDS);
      const text = JSON.stringify(decisions());
      expect(decisions()[0].data.reason).toBe('rule');
      for (const unwanted of ['git push *', 'git commit *', 'governance rule', 'is to ask']) {
         expect(text).not.toContain(unwanted);
      }
   });

   it('[H] the other fields of an entry are as before', () => {
      const { engine, decisions } = engineWith([{ pattern: 'ls *', action: 'approve' }], 'ask');
      engine.evaluateToolCall(rep('execute', { command: 'ls' }), IDS);
      engine.evaluateToolCall(rep('edit', { paths: ['/p/a.ts'] }), IDS);
      expect(decisions().map(entry => entry.data)).toEqual([
         { ...IDS, kind: 'execute', command: 'ls', action: 'approve', matchedRule: 'ls *' },
         {
            ...IDS, kind: 'edit', paths: ['/p/a.ts'], action: 'ask', matchedRule: 'default',
            reason: 'default',
         },
      ]);
   });

   it('the plain evaluate entry is not changed', () => {
      const { engine, decisions } = engineWith(GIT_RULES, 'ask');
      engine.evaluate('foo');
      expect(decisions().map(entry => entry.data))
         .toEqual([{ command: 'foo', matchedRule: 'default', action: 'ask' }]);
   });
});

describe('the `#` rule is not changed', () => {
   it('[H] echo \'a#b\' still asks under the shipped config, with the special character', () => {
      const decision = evaluateCommand(SHIPPED, "echo 'a#b'");
      expect(decision.action).toBe('ask');
      expect(causesOf(decision)).toEqual(['special_character']);
   });
});
