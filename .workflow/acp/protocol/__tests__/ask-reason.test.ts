import { describe, it, expect } from 'vitest';
import type { Cause } from '../../governance/types.js';
import { LIST_FROM_LABELS, askGroup, reasonSentence } from '../agent/ask-reason.js';
import { REASONS, linesOf } from './agent.helpers.js';

/** The words of each code, and how the sentences of one ask are put together. */
describe('the sentence of each code', () => {
   const PLAIN = [
      'default', 'redirect', 'command_substitution', 'special_character', 'unbalanced_quotes',
      'variable_expansion', 'unparseable', 'parent_segment', 'evaluation_error',
   ] as const;
   const TEN: Array<[string, Cause, string]> = [
      ['rule', { code: 'rule', labels: ['git push *'] }, REASONS.rule('git push *')],
      ...PLAIN.map((code): [string, Cause, string] => [code, { code }, REASONS[code]]),
   ];

   it.each(TEN)('[H] %s: the sentence is fixed', (_code, cause, sentence) => {
      expect(reasonSentence(cause)).toBe(sentence);
   });
});

describe('the group of an ask', () => {
   it('the label list starts at five labels', () => {
      expect(LIST_FROM_LABELS).toBe(5);
   });

   it('a group with no sentence is nothing', () => {
      expect(askGroup({ notShown: [], causes: [], joined: [] })).toBeUndefined();
   });

   it('the causes keep the order they came in', () => {
      const causes: Cause[] = [{ code: 'redirect' }, { code: 'default' }];
      expect(askGroup({ notShown: [], causes, joined: [] }))
         .toBe(linesOf(REASONS.redirect, REASONS.default));
   });
});
