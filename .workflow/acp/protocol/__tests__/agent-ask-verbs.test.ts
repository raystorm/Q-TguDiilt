import { isAbsolute, resolve } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import type { ToolCallReport } from '../../drivers/governed-driver.js';
import {
   approvalLinesIn, approvalText, askedAbout, cardIds, createCx, createDriverSpy, editWith, fsError,
   lastTitled, lstatOf, makeAgent, newSessionArgs, textParam,
} from './agent.helpers.js';

const ON_WINDOWS = 'win32' === process.platform;

type Write = NonNullable<ToolCallReport['write']>;

/** An edit report of `paths`; it says which write it is when `write` is given. */
const editOf = (paths: string[], write?: Write): ToolCallReport =>
   editWith([], { paths, ...(undefined !== write ? { write } : {}) });

/** What `lstat` was asked, and the title the ask shows, for an edit of `paths`. */
async function titled(paths: string[], write?: Write, answers: Record<string, string> = {}) {
   const fake = lstatOf(answers);
   const { request } = await askedAbout(editOf(paths, write), { lstat: fake.lstat });
   return { title: request.title as string, asked: fake.asked, request };
}

/** The verb of each write when the path is found, missing, or cannot be judged. */
const MATRIX: Record<string, [string, string, string]> = {
   replace: ['Edit', 'Create', 'Edit or create'],
   whole:   ['Overwrite', 'Create', 'Edit or create'],
   append:  ['Append', 'Append', 'Edit or create'],
   none:    ['Edit', 'Create', 'Edit or create'],
};
const LOOKUPS = [['found', 0], ['ENOENT', 1], ['EACCES', 2]] as const;
const VERBS = Object.entries(MATRIX).flatMap(([write, verbs]) => LOOKUPS.map(([answer, at]) => ({
   name:  `${write} write, lookup ${answer}`,
   write: 'none' === write ? undefined : write as Write,
   answer,
   verb:  verbs[at],
})));

describe('the verb comes from the write and what the lookup finds', () => {
   it.each(VERBS)('[H] $name: $verb', async ({ write, answer, verb }) => {
      const fake = lstatOf({ '/repo/a.ts': answer });
      const { request, detail, cx } = await askedAbout(editOf(['/repo/a.ts'], write), { lstat: fake.lstat });
      const title = `${verb} /repo/a.ts`;
      expect(request.title).toBe(title);
      expect(detail.title).toBe(title);
      expect(approvalLinesIn(cx)).toEqual([approvalText(title)]);
   });

   const AB = ['/repo/a.ts', '/repo/b.ts'];
   const MANY: Array<{ name: string; write?: Write; answers: Record<string, string>; title: string }> = [
      { name: 'whole, two found', write: 'whole',
         answers: { '/repo/a.ts': 'found', '/repo/b.ts': 'found' },
         title: 'Overwrite 2 paths: /repo/a.ts; /repo/b.ts' },
      { name: 'whole, one found and one missing', write: 'whole', answers: { '/repo/a.ts': 'found' },
         title: 'Edit or create 2 paths: /repo/a.ts; /repo/b.ts' },
      { name: 'replace, one found and one missing', write: 'replace', answers: { '/repo/a.ts': 'found' },
         title: 'Edit or create 2 paths: /repo/a.ts; /repo/b.ts' },
      { name: 'replace, two missing', write: 'replace', answers: {},
         title: 'Create 2 paths: /repo/a.ts; /repo/b.ts' },
      { name: 'append, one found and one missing', write: 'append', answers: { '/repo/a.ts': 'found' },
         title: 'Append 2 paths: /repo/a.ts; /repo/b.ts' },
      { name: 'append, one found and one that cannot be judged', write: 'append',
         answers: { '/repo/a.ts': 'found', '/repo/b.ts': 'EACCES' },
         title: 'Edit or create 2 paths: /repo/a.ts; /repo/b.ts' },
      { name: 'no write, two found', answers: { '/repo/a.ts': 'found', '/repo/b.ts': 'found' },
         title: 'Edit 2 paths: /repo/a.ts; /repo/b.ts' },
   ];

   it.each(MANY)('[H] several paths, $name', async ({ write, answers, title }) => {
      expect((await titled(AB, write, answers)).title).toBe(title);
   });

   it.each([
      ['a delete', { kind: 'delete', title: 'Remove', paths: ['/p'] }, 'Delete /p'],
      ['a move', { kind: 'move', title: 'Move', paths: ['/a', '/b'] }, 'Move: /a, /b'],
      ['an execute', { kind: 'execute', title: 'Run', command: 'ls' }, 'Run: ls'],
      ['a fetch', { kind: 'fetch', title: 'Get' }, 'Fetch (agent\'s description: "Get")'],
      ['an other', { kind: 'other', title: 'Switch' }, 'Other tool (agent\'s description: "Switch")'],
   ] as Array<[string, ToolCallReport, string]>)(
      '[H] a write on %s changes nothing', async (_name, report, title) => {
         for (const write of ['whole', 'append'] as const) {
            const fake = lstatOf({ '/p': 'found' });
            const { request } = await askedAbout({ ...report, write }, { lstat: fake.lstat });
            expect(request.title).toBe(title);
            expect(fake.asked).toEqual([]);
         }
      },
   );

   it.each(['Overwrite /etc/passwd', 'Append', 'Create'])(
      '[H] nothing the agent writes picks the verb: the agent title "%s"', async agentTitle => {
         const report: ToolCallReport = {
            kind: 'edit', title: agentTitle, paths: ['/repo/a.ts'],
            rawInput: { path: '/repo/a.ts', write: 'append' },
         };
         const { request } = await askedAbout(report, { lstat: lstatOf({ '/repo/a.ts': 'found' }).lstat });
         expect(request.title).toBe('Edit /repo/a.ts');
         expect(request.rawInput.agentTitle).toBe(agentTitle);
      },
   );

   it.each([undefined, 'replace', 'whole', 'append'] as const)(
      'an edit with no path says so, for the write %s', async write => {
         // Only a governance failure asks about an edit with no path: a rule denies it otherwise.
         const failing = { evaluateToolCall: () => { throw new Error('evaluation blew up'); } };
         const { request } = await askedAbout(editOf([], write), { governance: failing });
         expect(request.title).toBe('Edit (no details given)');
      },
   );

   it('[H] the title is made once, and the detail, request, chat line and outcome say it', async () => {
      let lookups = 0;
      const lstat = () => 0 === lookups++ ? Promise.resolve({}) : Promise.reject(fsError('ENOENT'));
      const { request, detail, cx } = await askedAbout(editOf(['/repo/a.ts'], 'whole'), { lstat });
      expect(lookups).toBe(1);
      for (const title of [request.title, detail.title]) { expect(title).toBe('Overwrite /repo/a.ts'); }
      expect(approvalLinesIn(cx)).toEqual([approvalText('Overwrite /repo/a.ts')]);
      expect(lastTitled(cx, cardIds(cx)[0]).title).toBe('Overwrite /repo/a.ts - allowed by you');
   });
});

describe.skipIf(ON_WINDOWS)('a relative path is resolved against the working folder, then looked up', () => {
   it.each([
      ['src/a.ts', '/work/src/a.ts'],
      ['./a.ts', '/work/a.ts'],
      ['../a.ts', '/a.ts'],
      ['a.ts', '/work/a.ts'],
      ['~/a.ts', '/work/~/a.ts'],
      ['$HOME/a.ts', '/work/$HOME/a.ts'],
   ])('[H] %s is looked up as %s, and the title shows it as given', async (path, looked) => {
      const found = await titled([path], undefined, { [looked]: 'found' });
      expect(found.asked).toEqual([looked]);
      expect(found.title).toBe(`Edit ${path}`);
      const missing = await titled([path]);
      expect(missing.asked).toEqual([looked]);
      expect(missing.title).toBe(`Create ${path}`);
      expect(missing.request.locations).toEqual([{ path }]);
   });

   it('[H] an absolute path is looked up exactly as given, and the title and locations carry it', async () => {
      for (const path of ['/repo/src/../a.ts', '/repo//a.ts']) {
         const { asked, title, request } = await titled([path], undefined, { [path]: 'found' });
         expect(asked).toEqual([path]);
         expect(title).toBe(`Edit ${path}`);
         expect(request.locations).toEqual([{ path }]);
      }
   });

   it('[H] the base is the working folder given, not the folder of the changeover files', async () => {
      const fake = lstatOf();
      await askedAbout(editOf(['src/a.ts']), { lstat: fake.lstat, cwd: '/other', workDir: '/elsewhere' });
      expect(fake.asked).toEqual(['/other/src/a.ts']);
   });

   it('[H] with no working folder given, the process\'s is the base, taken when the ask is made', async () => {
      const fake   = lstatOf();
      const driver = createDriverSpy(async (_command: string, options: any) => {
         await options.onToolCall({ ...editOf(['src/a.ts']), id: 'c1' });
         return { text: '', sessionId: 'drv', toolCalls: [] };
      });
      const { agent } = makeAgent({ driver, lstat: fake.lstat, cwd: undefined });
      const { sessionId } = await agent.newSession(newSessionArgs());
      const folder = vi.spyOn(process, 'cwd').mockReturnValue('/process-folder');
      try { await agent.prompt({ sessionId, ...textParam('go') }, createCx()); }
      finally { folder.mockRestore(); }
      expect(fake.asked).toEqual(['/process-folder/src/a.ts']);
   });

   it('each resolved path is looked up once for the whole ask, the title\'s paths first', async () => {
      const fake = lstatOf();
      const blocks = [
         { path: '/work/src/a.ts', oldText: null, newText: 'a' },
         { path: 'c.ts',           oldText: null, newText: 'c' },
         { path: './c.ts',         oldText: null, newText: 'd' },
         { path: '/repo/b.ts',     oldText: 'x',  newText: 'y' },
      ];
      await askedAbout(
         editWith(blocks, { paths: ['src/a.ts', '/repo/b.ts', '/work/src/a.ts'] }), { lstat: fake.lstat },
      );
      expect(fake.asked).toEqual(['/work/src/a.ts', '/repo/b.ts', '/work/c.ts']);
   });

   const ORDINARY: string[] = [
      'C:\\work\\a.ts', 'notes:v2.txt', 'a:b:c', 'mailto:a@b.c', 'filesystem:a', 'file2:/x', 'myfile:/x',
      'http:/x', 'https:x', '1http://x', '_x://y', 'a_b://x', 'ht tp://x', '://x', '//x/y',
      '\\\\server\\share\\a.ts', ' https://x', '\thttp://x', 'src/http://x', './file://x', '../file:/x',
      '\u00e9x://y',
   ];

   it.each(ORDINARY)('[H] %j is an ordinary path: resolved, looked up, and given a verb', async path => {
      const looked = isAbsolute(path) ? path : resolve('/work', path);
      const found = await titled([path], undefined, { [looked]: 'found' });
      expect(found.asked).toEqual([looked]);
      expect(found.title).toBe(`Edit ${path}`);
   });
});

describe('a URL path is not looked up, and is never joined with the working folder', () => {
   const URLS: string[] = [
      'file:///repo/a.ts', 'file:/repo/a.ts', 'file:a.ts', 'file:',
      'FILE:///repo/a.ts', 'File:/repo/a.ts', 'fILE:a.ts',
      'http://x/y', 'https://x/y', 'HTTPS://x/y', 'Http://x', 'ftp://h/p',
      'git+ssh://h/p', 'a.b-c+d://x', 'x1://y', 'vscode-remote://h/p', 'C://work/a.ts', 'http://',
   ];

   it.each(URLS)('[H] %s is edit or create for every write, and `lstat` is not asked', async url => {
      for (const write of [undefined, 'replace', 'whole', 'append'] as const) {
         const fake = lstatOf({ [url]: 'found' });
         const { request } = await askedAbout(editOf([url], write), { lstat: fake.lstat });
         expect(request.title).toBe(`Edit or create ${url}`);
         expect(request.locations).toEqual([{ path: url }]);
         expect(fake.asked).toEqual([]);
      }
   });
});
