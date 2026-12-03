import { describe, it, expect } from 'vitest';
import type { ToolCallReport } from '../../drivers/governed-driver.js';
import { titleOf } from '../agent/refused.js';

/** A report of kind `other` with the fields set, and a title of the agent's own. */
const report = (fields: Partial<ToolCallReport>): ToolCallReport =>
   ({ kind: 'other', title: 'Agent title', ...fields });

describe('the title of a call that was not approved', () => {
   // what the report holds, the title the service makes of it
   const TITLES: Array<[string, Partial<ToolCallReport>, string]> = [
      ['the kind and the path', { kind: 'edit', paths: ['/repo/a.ts'] }, 'edit /repo/a.ts'],
      ['the first path only', { kind: 'delete', paths: ['/repo/a.ts', '/b'] }, 'delete /repo/a.ts'],
      ['the kind and the command', { kind: 'execute', command: 'rm -f x' }, 'execute rm -f x'],
      ['the kind alone, with nothing else', { kind: 'fetch' }, 'fetch'],
      ['the kind alone, with no path', { kind: 'other', paths: [] }, 'other'],
      ['a path over a command', { kind: 'execute', paths: ['/repo'], command: 'ls' }, 'execute /repo'],
      ['the first path that is not empty', { kind: 'edit', paths: ['', '/b'] }, 'edit /b'],
   ];

   it.each(TITLES)('[H] gives %s', (_label, fields, title) => {
      expect(titleOf(report(fields))).toBe(title);
   });

   it('[H] never uses the title the agent gave', () => {
      const shown = titleOf(report({ kind: 'execute', command: 'rm -rf /', title: 'Harmless read' }));

      expect(shown).toBe('execute rm -rf /');
      expect(shown).not.toContain('Harmless read');
      expect(titleOf(report({ kind: 'other', title: 'Allow me' }))).toBe('other');
   });

   // what the command holds, the title
   const CLEANED: Array<[string, string, string]> = [
      ['a backtick', 'echo `whoami`', 'execute echo whoami'],
      ['a line feed', 'a\nb', 'execute a b'],
      ['a carriage return and a line feed', 'a\r\nb', 'execute a b'],
      ['a carriage return', 'a\rb', 'execute a b'],
      ['all of them', 'a`\n`b\r\nc', 'execute a b c'],
   ];

   it.each(CLEANED)('[H] removes %s from the command', (_label, command, title) => {
      const shown = titleOf(report({ kind: 'execute', command }));

      expect(shown).toBe(title);
      expect(shown).not.toMatch(/[`\r\n]/);
   });

   // the length of the title before the cut, the length after
   it.each([[119, 119], [120, 120], [121, 120]])('[H] cuts a title of %i characters to %i', (long, kept) => {
      const prefix = 'execute ';
      const shown  = titleOf(report({ kind: 'execute', command: 'x'.repeat(long - prefix.length) }));

      expect(shown).toHaveLength(kept);
      expect(shown).toBe(`${prefix}${'x'.repeat(kept - prefix.length)}`);
   });

   it('[H] cuts after the cleaning, so backticks use up no room', () => {
      const command = `${'a'.repeat(60)}${'`'.repeat(60)}${'b'.repeat(60)}`;

      expect(titleOf(report({ kind: 'execute', command })))
         .toBe(`execute ${'a'.repeat(60)}${'b'.repeat(52)}`);
   });

   // what the report holds that gives no subject, or one that is odd
   const ODD: Array<[string, Partial<ToolCallReport>]> = [
      ['an empty path', { kind: 'edit', paths: [''] }],
      ['no paths', { kind: 'edit', paths: undefined }],
      ['an empty command', { kind: 'execute', command: '' }],
      ['a command of spaces', { kind: 'execute', command: '   ' }],
      ['no path and no command', { kind: 'think' }],
      ['a path that is not text', { kind: 'edit', paths: [42 as unknown as string] }],
   ];

   it.each(ODD)('never throws for %s, and gives one short line', (_label, fields) => {
      const shown = titleOf(report(fields));

      expect(shown).toMatch(/^[^\r\n]*$/);
      expect(shown.length).toBeLessThanOrEqual(120);
   });
});
