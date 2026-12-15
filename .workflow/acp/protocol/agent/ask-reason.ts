/**
 * Why an ask asks, in words. Governance gives each ask its causes, a code each; the service
 * maps every code to one fixed sentence, so nothing the agent writes can pose as the reason. A
 * `rule` sentence names the labels of the asking rules: they come from the config, and each is
 * shown in a code span, so a label with a backtick or a line break cannot break the line.
 *
 * The sentences of one ask make its group, in this order: the sentences that say why no diff is
 * shown, the causes in the order governance gave them, then the sentences that say a line break
 * was assumed. The group is text in markdown, shown in the chat line and as the first block of
 * the ask's content.
 */
import type { Cause } from '../../governance/types.js';
import { codeSpan } from './ask-title.js';

/** From this many labels in the `rule` cause the group is a bulleted list. */
export const LIST_FROM_LABELS = 5;

/** The words before the labels of a `rule` cause. */
const RULE_LEAD = 'A governance rule asks for this:';

/** The sentence of every code that has no labels. The service writes them, never the agent. */
const SENTENCES: Record<Exclude<Cause['code'], 'rule'>, string> = {
   default:              'No governance rule covers this, and the default is to ask.',
   redirect:             'The command reads or writes a file (`>`, `>>`, `<`); '
      + 'the target is not checked.',
   command_substitution: 'The command has `$(` or a backtick, which governance cannot check.',
   special_character:    'The command has `#`, a tab or a line break, '
      + 'which governance cannot check.',
   unbalanced_quotes:    'The command\'s quotes do not close.',
   variable_expansion:   'The command uses a `$` variable outside single quotes.',
   unparseable:          'Governance could not split the command.',
   parent_segment:       'The path holds `..`, so governance cannot tell where it points.',
   evaluation_error:     'Governance could not evaluate this action.',
};

type RuleCause = Extract<Cause, { code: 'rule' }>;

const isRule = (cause: Cause): cause is RuleCause => 'rule' === cause.code;

/** The fixed sentence of a cause, with the labels of a `rule` inline: the lines form. */
export function reasonSentence(cause: Cause): string {
   return isRule(cause)
      ? `${RULE_LEAD} ${cause.labels.map(label => codeSpan(label)).join(', ')}.`
      : SENTENCES[cause.code];
}

/** A sentence as a bullet; the `rule` sentence has its labels as sub-bullets under it. */
function bullet(cause: Cause): string {
   if (!isRule(cause)) { return `- ${reasonSentence(cause)}`; }
   return [`- ${RULE_LEAD}`, ...cause.labels.map(label => `  - ${codeSpan(label)}`)].join('\n');
}

/**
 * The text of an ask's group, or `undefined` when it has no sentence. It does not reorder.
 * - Lines form: each sentence on its own line, every one but the last ending with two spaces
 *   (a line break in markdown). One sentence is that sentence alone.
 * - Bulleted form, when the `rule` cause has `LIST_FROM_LABELS` labels or more: every sentence is
 *   a bullet and the labels are sub-bullets of the `rule` bullet. No line ends with spaces.
 */
export function askGroup(
   { notShown, causes, joined }: { notShown: string[]; causes: Cause[]; joined: string[] },
): string | undefined {
   if (0 === notShown.length + causes.length + joined.length) { return undefined; }
   const rule = causes.find(isRule);
   if (undefined !== rule && LIST_FROM_LABELS <= rule.labels.length) {
      return [
         ...notShown.map(sentence => `- ${sentence}`), ...causes.map(bullet),
         ...joined.map(sentence => `- ${sentence}`),
      ].join('\n');
   }
   return [...notShown, ...causes.map(reasonSentence), ...joined].join('  \n');
}
