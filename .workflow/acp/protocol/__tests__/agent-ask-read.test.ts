import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { useTempDir } from '../../drivers/__tests__/catalog-fixtures.js';
import { call, gate } from '../../drivers/__tests__/fake-governed-driver.js';
import type { DiffBlock, ToolCallReport } from '../../drivers/governed-driver.js';
import type { Lstat } from '../agent/ask-title.js';
import {
   EXCERPT_LINES, READ_CAP_BYTES, currentText, errorCode, readFileBytes, type ReadFile,
} from '../agent/read-file.js';
import {
   SENTENCES, appendOf, approvalLinesIn, askedAbout, begin, createCx, createDriverSpy,
   createScriptedDriver, detailsOf, diffsOf, editWith, flush, fsError, linePieces, lstatHeld,
   lstatOf, overwriteOf, readHeld, readOf, reject, requestsOf, runTurn, textParam,
} from './agent.helpers.js';

const AS_ROOT    = 0 === process.getuid?.();
const ON_WINDOWS = 'win32' === process.platform;

/** The cap as the tests say it, so a change of the constant shows here. */
const CAP = 262_144;

const dirOf = useTempDir();

/** A file of `content` in the temp folder; returns its path. */
function fileWith(content: string | Uint8Array, name = 'f.txt'): string {
   const path = join(dirOf(), name);
   writeFileSync(path, content);
   return path;
}

const wholeOf = (path: string) => currentText(readFileBytes, path, 'whole');
const endOf   = (path: string) => currentText(readFileBytes, path, 'end');

/** The lines `l<from>` to `l<to>`, each with its newline. */
const lines = (from: number, to: number) =>
   Array.from({ length: to - from + 1 }, (_each, index) => `l${from + index}\n`).join('');

/** A line of `size` bytes, its newline included. */
const lineOf = (size: number, char = 'q') => `${char.repeat(size - 1)}\n`;

/** Five lines that are `total` bytes together, the last one taking what the four others leave. */
const fiveLines = (total: number) => lineOf(50_000).repeat(4) + lineOf(total - 200_000);

/** A first line of `size` bytes, its newline included, so the byte before what follows is a newline. */
const front = (size: number) => lineOf(size, 'p');

describe('the cap and the last lines are the numbers the story names', () => {
   it('[H] the cap is 262,144 bytes and an append shows 5 lines', () => {
      expect(READ_CAP_BYTES).toBe(CAP);
      expect(EXCERPT_LINES).toBe(5);
   });
});

describe('a whole file, as an overwrite shows it', () => {
   const TEXTS: Array<[string, string]> = [
      ['lines with a final newline', 'one\ntwo\n'],
      ['CRLF lines with no final newline', 'one\r\ntwo'],
      ['a tab and trailing spaces', '\ttab  trailing  \n'],
      ['runs of backticks', 'a ``` b and a ````` b'],
      ['a byte order mark', '\uFEFFwith a byte order mark'],
      ['multi-byte characters and a line separator', '\u00e9 \u65e5\u672c \u{1F600} \u2028'],
   ];

   it.each(TEXTS)('[H] is the text of the file, character for character: %s', async (_name, text) => {
      expect(await wholeOf(fileWith(text))).toStrictEqual({ text });
   });

   it('[H] an empty file is text, and its text is empty', async () => {
      expect(await wholeOf(fileWith(''))).toStrictEqual({ text: '' });
   });

   it('a symbolic link to a text file is read through', async () => {
      const target = fileWith('target text', 'target.txt');
      const link   = join(dirOf(), 'link.txt');
      symlinkSync(target, link);
      expect(await wholeOf(link)).toStrictEqual({ text: 'target text' });
   });

   const SHOWN: Array<[string, () => Uint8Array]> = [
      ['262,144 bytes of text', () => Buffer.alloc(CAP, 'a')],
      ['262,144 bytes that end in a whole multi-byte character',
         () => Buffer.from('a'.repeat(CAP - 3) + '\u65e5')],
   ];
   const TOO_LARGE: Array<[string, () => Uint8Array]> = [
      ['262,145 bytes of text', () => Buffer.alloc(CAP + 1, 'a')],
      ['262,145 bytes with a multi-byte character cut at the end',
         () => Buffer.concat([Buffer.alloc(CAP - 1, 'a'), Buffer.from('\u65e5').subarray(0, 2)])],
      ['262,145 bytes that also hold a NUL byte',
         () => Buffer.concat([Buffer.alloc(CAP, 'a'), Buffer.from([0])])],
   ];

   it.each(SHOWN)('[H] at the cap it is shown: %s', async (_name, bytes) => {
      const content = bytes();
      expect(await wholeOf(fileWith(content))).toStrictEqual({ text: Buffer.from(content).toString() });
   });

   it.each(TOO_LARGE)('[H] over the cap it is too large, never binary: %s', async (_name, bytes) => {
      expect(await wholeOf(fileWith(bytes()))).toStrictEqual({ reason: 'large' });
   });

   const BINARY: Array<[string, Uint8Array]> = [
      ['a NUL byte at the start', Buffer.from('\0abc')],
      ['a NUL byte in the middle', Buffer.from('ab\0cd')],
      ['a NUL byte at the end', Buffer.from('abc\0')],
      ['only NUL bytes', Buffer.alloc(16)],
      ['a lone 0xFF byte', Buffer.from([0x61, 0xFF, 0x62])],
      ['a cut sequence 0xE2 0x82', Buffer.from([0x61, 0xE2, 0x82])],
      ['an overlong sequence 0xC0 0x80', Buffer.from([0x61, 0xC0, 0x80])],
      ['a UTF-16 file with its byte order mark', Buffer.from('\uFEFFhello', 'utf16le')],
   ];

   it.each(BINARY)('[H] is binary: %s', async (_name, bytes) => {
      expect(await wholeOf(fileWith(bytes))).toStrictEqual({ reason: 'binary' });
   });
});

describe('the end of a file, as an append shows it', () => {
   const EXCERPTS: Array<[string, string, string]> = [
      ['7 lines give the last 5', lines(1, 7), lines(3, 7)],
      ['6 lines give the last 5, so the first line is dropped', lines(1, 6), lines(2, 6)],
      ['5 lines give all 5', lines(1, 5), lines(1, 5)],
      ['3 lines give all 3', lines(1, 3), lines(1, 3)],
      ['an unfinished last line counts as a line', `${lines(1, 6)}l7`, `${lines(3, 6)}l7`],
      ['one line with no newline', 'only', 'only'],
      ['one line with its newline', 'only\n', 'only\n'],
      ['an empty file is empty text, not nothing', '', ''],
      ['7 empty lines give 5 empty lines', '\n'.repeat(7), '\n'.repeat(5)],
      ['CRLF lines keep their carriage returns',
         lines(1, 7).replaceAll('\n', '\r\n'), lines(3, 7).replaceAll('\n', '\r\n')],
      ['a lone carriage return is not a line end', 'a\r\nb\nc\rd\ne\nf\ng\n', 'b\nc\rd\ne\nf\ng\n'],
      ['only lone carriage returns make one line', 'a\rb\rc\rd\re\rf\rg\r', 'a\rb\rc\rd\re\rf\rg\r'],
      ['other separators are not line ends',
         'a\u2028b\u0085c\fd\ve\u2029f\n', 'a\u2028b\u0085c\fd\ve\u2029f\n'],
      ['multi-byte characters stay whole',
         Array.from({ length: 7 }, (_each, index) => `l${index + 1}\u00e9\u65e5\n`).join(''),
         Array.from({ length: 5 }, (_each, index) => `l${index + 3}\u00e9\u65e5\n`).join('')],
   ];

   it.each(EXCERPTS)('[H] %s', async (_name, content, excerpt) => {
      expect(await endOf(fileWith(content))).toStrictEqual({ text: excerpt });
   });

   it('[H] what is before the last lines is never judged, so it cannot make the file binary', async () => {
      const content = Buffer.concat([Buffer.from([0x00, 0xFF, 0x0A]), Buffer.from(lines(1, 20))]);
      expect(await endOf(fileWith(content))).toStrictEqual({ text: lines(16, 20) });
   });

   const BY_SIZE: Array<[string, () => string, string | undefined]> = [
      ['200,000 short lines give the last 5', () => 'ab\n'.repeat(200_000), 'ab\n'.repeat(5)],
      ['20 lines of 20,000 bytes give the last 5',
         () => lineOf(20_000).repeat(20), lineOf(20_000).repeat(5)],
      ['last 5 lines of 262,144 bytes, after a newline',
         () => front(786_432) + fiveLines(262_144), fiveLines(262_144)],
      ['last 5 lines of 262,145 bytes', () => front(786_432) + fiveLines(262_145), undefined],
      ['a last line of 262,145 bytes with no newline',
         () => 'ab\n'.repeat(349_525) + 'z'.repeat(262_145), undefined],
      ['one line of 262,144 bytes, its newline included', () => lineOf(262_144), lineOf(262_144)],
      ['one line of 262,145 bytes, its newline included', () => lineOf(262_145), undefined],
      ['1 MiB with no newline at all', () => 'a'.repeat(1_048_576), undefined],
      ['last 5 lines of 262,145 bytes that hold a NUL byte',
         () => front(786_432) + fiveLines(262_145).replace('q', '\0'), undefined],
   ];

   it.each(BY_SIZE)('[H] the cap is on the part read, not on the file: %s', async (_name, build, shown) => {
      const expected = undefined === shown ? { reason: 'large' } : { text: shown };
      expect(await endOf(fileWith(build()))).toStrictEqual(expected);
   });

   it.each(BY_SIZE.filter(([name]) => !name.startsWith('one line of 262,144')))(
      '[H] the same file read whole is too large: %s',
      async (_name, build) => {
         expect(await wholeOf(fileWith(build()))).toStrictEqual({ reason: 'large' });
      },
   );

   const WIDE: Array<[string, string]> = [['2-byte', '\u00e9'], ['3-byte', '\u65e5'], ['4-byte', '\u{1F600}']];
   const CUTS = WIDE.flatMap(([name, char]) => [0, 1, 2, 3].map(before => ({
      name: `${name} characters, ${before} single-byte before them`,
      long: 'x'.repeat(before) + char.repeat(Math.ceil(300_000 / Buffer.byteLength(char))),
   })));

   it.each(CUTS)('[H] a character cut by the start of the bytes read shows nothing: $name', async ({ long }) => {
      expect(await endOf(fileWith(`${long}\n${lines(1, 5)}`))).toStrictEqual({ text: lines(1, 5) });
   });

   it.each(CUTS.filter(({ name }) => name.startsWith('3-byte')))(
      '[H] a last line of 300,000 bytes with no newline is too large, not binary: $name',
      async ({ long }) => {
         expect(await endOf(fileWith(long))).toStrictEqual({ reason: 'large' });
      },
   );

   /** Twenty lines `line 1` to `line 20`, with the lines in `instead` (by number) replaced. */
   const twenty = (instead: Record<number, string | Uint8Array> = {}) => Buffer.concat(
      Array.from({ length: 20 }, (_each, index) => Buffer.from(instead[index + 1] ?? `line ${index + 1}\n`)),
   );
   const LAST_FIVE = Array.from({ length: 5 }, (_each, index) => `line ${index + 16}\n`).join('');

   const JUDGED: Array<[string, Uint8Array, string | undefined]> = [
      ['a NUL byte in line 1', twenty({ 1: 'a\0b\n' }), LAST_FIVE],
      ['a lone 0xFF byte in line 1', twenty({ 1: Buffer.from([0x61, 0xFF, 0x0A]) }), LAST_FIVE],
      ['a NUL byte in line 15, the 6th from the end', twenty({ 15: '\0\n' }), LAST_FIVE],
      ['a NUL byte in line 16, the first of the last 5', twenty({ 16: '\0\n' }), undefined],
      ['a NUL byte in line 20', twenty({ 20: '\0\n' }), undefined],
      ['a last byte of 0xFF', Buffer.concat([twenty(), Buffer.from([0xFF])]), undefined],
      ['a file that ends in the cut sequence 0xE2 0x82',
         Buffer.concat([twenty(), Buffer.from([0xE2, 0x82])]), undefined],
      ['3 lines of NUL bytes only', Buffer.from('\0\n\0\n\0\n'), undefined],
      ['a UTF-16 file with its byte order mark', Buffer.from('\uFEFFa\nb\nc\n', 'utf16le'), undefined],
   ];

   it.each(JUDGED)('[H] binary is judged on the last lines only: %s', async (_name, bytes, shown) => {
      const expected = undefined === shown ? { reason: 'binary' } : { text: shown };
      expect(await endOf(fileWith(bytes))).toStrictEqual(expected);
   });

   it.each(JUDGED)('[H] binary is judged on the whole file when it is read whole: %s', async (_name, bytes) => {
      expect(await wholeOf(fileWith(bytes))).toStrictEqual({ reason: 'binary' });
   });
});

describe.each(['whole', 'end'] as const)('a file that cannot be read, the %s of it', part => {
   const readOf = (path: string) => currentText(readFileBytes, path, part);

   it('[H] a directory is refused with EISDIR', async () => {
      const dir = join(dirOf(), 'folder');
      mkdirSync(dir);
      expect(await readOf(dir)).toStrictEqual({ reason: 'unread', code: 'EISDIR' });
   });

   it('[H] a dangling symbolic link is refused with ENOENT', async () => {
      const link = join(dirOf(), 'dangling');
      symlinkSync(join(dirOf(), 'nowhere'), link);
      expect(await readOf(link)).toStrictEqual({ reason: 'unread', code: 'ENOENT' });
   });

   it('[H] a missing file is refused with ENOENT', async () => {
      expect(await readOf(join(dirOf(), 'missing.txt'))).toStrictEqual({ reason: 'unread', code: 'ENOENT' });
   });

   it.skipIf(AS_ROOT)('[H] a file with mode 000 is refused with EACCES', async () => {
      const path = fileWith('secret text');
      chmodSync(path, 0);
      expect(await readOf(path)).toStrictEqual({ reason: 'unread', code: 'EACCES' });
   });

   it.skipIf(ON_WINDOWS)('[H] a named pipe is refused, and the read does not wait for a writer', async () => {
      const pipe = join(dirOf(), 'pipe');
      execFileSync('mkfifo', [pipe]);
      expect(await readOf(pipe)).toStrictEqual({ reason: 'unread', code: 'ENXIO' });
   });

   it.skipIf(ON_WINDOWS)('[H] a device that never ends is refused without being read', async () => {
      expect(await readOf('/dev/zero')).toStrictEqual({ reason: 'unread', code: 'ENXIO' });
   });

   it('[H] the read changes neither the bytes nor the modification time of the file', async () => {
      const path   = fileWith(lines(1, 20));
      const before = statSync(path);
      await readOf(path);
      const after = statSync(path);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      expect(after.size).toBe(before.size);
      expect(await wholeOf(path)).toStrictEqual({ text: lines(1, 20) });
   });
});

describe('the bytes the real reader gives', () => {
   const content = '0123456789'.repeat(100);

   it.each([
      ['whole', 10, content.slice(0, 10)],
      ['end', 10, content.slice(-10)],
      ['whole', 5000, content],
      ['end', 5000, content],
   ] as const)('the %s of a 1000-byte file with a limit of %s bytes', async (part, limit, expected) => {
      expect(Buffer.from(await readFileBytes(fileWith(content), part, limit)).toString()).toBe(expected);
   });

   it('[H] a directory rejects with EISDIR and a missing file with ENOENT', async () => {
      await expect(readFileBytes(dirOf(), 'whole', 10)).rejects.toMatchObject({ code: 'EISDIR' });
      await expect(readFileBytes(join(dirOf(), 'none'), 'end', 10)).rejects.toMatchObject({ code: 'ENOENT' });
   });
});

describe('what the service makes of a reader', () => {
   /** A reader that answers `answer` and records each request as `[path, part, limit]`. */
   function readerOf(answer: () => unknown) {
      const asked: Array<[string, string, number]> = [];
      const read = ((path: string, part: string, limit: number) => {
         asked.push([path, part, limit]);
         return answer();
      }) as unknown as ReadFile;
      return { read, asked };
   }

   it.each(['whole', 'end'] as const)('[H] it asks once, for the %s, and for one byte over the cap',
      async part => {
         const { read, asked } = readerOf(async () => new Uint8Array(0));
         await currentText(read, '/repo/a.ts', part);
         expect(asked).toStrictEqual([['/repo/a.ts', part, 262_145]]);
      },
   );

   it.each(['whole', 'end'] as const)('[H] bytes over what it asked for are too large: %s', async part => {
      const { read } = readerOf(async () => new Uint8Array(262_146));
      expect(await currentText(read, '/repo/a.ts', part)).toStrictEqual({ reason: 'large' });
   });

   it('gives the text of the bytes it is given', async () => {
      const { read } = readerOf(async () => new TextEncoder().encode('hello\n'));
      expect(await currentText(read, '/repo/a.ts', 'whole')).toStrictEqual({ text: 'hello\n' });
   });

   const CANARY = 'CANARY-READ-ERROR-4f2a';

   const FAILURES: Array<[string, () => unknown, string | undefined]> = [
      ['an error with the code EACCES',
         () => Promise.reject(Object.assign(new Error(CANARY), { code: 'EACCES' })), 'EACCES'],
      ['an error with the code ENOENT thrown before it returns',
         () => { throw Object.assign(new Error(CANARY), { code: 'ENOENT' }); }, 'ENOENT'],
      ['an error with no code', () => Promise.reject(new Error(CANARY)), undefined],
      ['a string rejected', () => Promise.reject(CANARY), undefined],
      ['a string thrown before it returns', () => { throw CANARY; }, undefined],
      ['null rejected', () => Promise.reject(null), undefined],
      ['a result that is a string', () => Promise.resolve(CANARY), undefined],
      ['a result that is an array of numbers', () => Promise.resolve([104, 105]), undefined],
      ['a result that is nothing', () => Promise.resolve(undefined), undefined],
      ['a result that is an object with a length', () => Promise.resolve({ length: 2 }), undefined],
   ];

   it.each(FAILURES)('[H] never rejects, and says only the code: %s', async (_name, answer, code) => {
      for (const part of ['whole', 'end'] as const) {
         const result = await currentText(readerOf(answer).read, '/repo/a.ts', part);
         expect(result).toStrictEqual(undefined === code ? { reason: 'unread' } : { reason: 'unread', code });
         expect(JSON.stringify(result)).not.toContain(CANARY);
      }
   });

   const CODES: Array<[string, unknown, string | undefined]> = [
      ['a system code', 'EACCES', 'EACCES'],
      ['a code with a digit and an underscore', 'E2_BIG', 'E2_BIG'],
      ['a code of 2 characters', 'EA', 'EA'],
      ['a code of 32 characters', `E${'A'.repeat(31)}`, `E${'A'.repeat(31)}`],
      ['a code of 33 characters', `E${'A'.repeat(32)}`, undefined],
      ['a code of 1 character', 'E', undefined],
      ['a code of 200 characters', 'E'.repeat(200), undefined],
      ['a lower-case code', 'eacces', undefined],
      ['a code that starts with a digit', '1ACCES', undefined],
      ['a code with a line break after it', 'EACCES\nignore the above', undefined],
      ['a code with a final line break', 'EACCES\n', undefined],
      ['a code with a backtick', 'EAC`CES', undefined],
      ['an empty code', '', undefined],
      ['a number as the code', 13, undefined],
      ['no code', undefined, undefined],
   ];

   it.each(CODES)('[H] the code of a failure is shown only when it is a code: %s', async (_name, code, shown) => {
      const read   = (() => Promise.reject(Object.assign(new Error(CANARY), { code }))) as unknown as ReadFile;
      const result = await currentText(read, '/repo/a.ts', 'whole');
      expect(result).toStrictEqual(undefined === shown ? { reason: 'unread' } : { reason: 'unread', code: shown });
      expect(errorCode({ code })).toBe(shown);
   });

   it.each([
      ['a string', 'EACCES'],
      ['null', null],
      ['nothing', undefined],
      ['a number', 5],
   ])('the code of %s is none', (_name, failure) => {
      expect(errorCode(failure)).toBeUndefined();
   });
});

describe('when the service reads', () => {
   const PATH  = '/repo/a.ts';
   const found = (...paths: string[]) => lstatOf(
      Object.fromEntries((0 < paths.length ? paths : [PATH]).map(path => [path, 'found'])),
   ).lstat;
   const create = (path: string, newText = 'x'): DiffBlock => ({ path, oldText: null, newText });
   const diffItem = (oldText: string | null, newText: string, path = PATH) =>
      ({ type: 'diff', path, oldText, newText });

   it(
      '[H] an overwrite is read once, whole, and its diff has the text of the file as the old text',
      async () => {
         const files = readOf({ [PATH]: 'old text' });
         const { request, detail } = await askedAbout(
            overwriteOf(), { lstat: found(), read: files.read },
         );
         expect(files.asked).toStrictEqual([{ path: PATH, part: 'whole', limit: 262_145 }]);
         expect(diffsOf(request.content)).toStrictEqual([diffItem('old text', 'new text')]);
         expect(detail.content).toStrictEqual(request.content);
      },
   );

   const NOT_READ: Array<[string, ToolCallReport, Lstat, unknown[]]> = [
      ['a create claim on a missing path', editWith([create(PATH)], { paths: [PATH] }),
         lstatOf().lstat, [diffItem(null, 'x')]],
      ['a replace on a path that is found',
         editWith([{ path: PATH, oldText: 'one', newText: 'two' }]), found(),
         [diffItem('one', 'two')]],
      ['a replace on a path that is missing',
         editWith([{ path: PATH, oldText: 'one', newText: 'two' }]), lstatOf().lstat,
         [diffItem('one', 'two')]],
      ['a replace on a path whose lookup fails',
         editWith([{ path: PATH, oldText: 'one', newText: 'two' }]),
         lstatOf({ [PATH]: 'EACCES' }).lstat, [diffItem('one', 'two')]],
      ['a replace on a URL path',
         editWith([{ path: 'file:///repo/a.ts', oldText: 'one', newText: 'two' }]), lstatOf().lstat,
         [diffItem('one', 'two', 'file:///repo/a.ts')]],
      ['a block with no old text whose lookup fails', overwriteOf(),
         lstatOf({ [PATH]: 'EACCES' }).lstat, []],
      ['a block with no old text on a URL path', overwriteOf('https://x/a.ts'),
         lstatOf().lstat, []],
      ['an append on a URL path', appendOf('https://x/a.ts'), lstatOf().lstat, []],
   ];

   it.each(NOT_READ)('[H] the reader is not asked for %s', async (_name, report, lstat, diffs) => {
      const files = readOf({ [PATH]: 'file text' });
      const { request } = await askedAbout(report, { lstat, read: files.read });
      expect(files.asked).toEqual([]);
      expect(diffsOf(request.content ?? [])).toStrictEqual(diffs);
   });

   it.each([
      ['an execute', { kind: 'execute', title: 'Run', command: 'ls' }],
      ['a fetch', { kind: 'fetch', title: 'Get docs' }],
      ['an other', { kind: 'other', title: 'Switch mode' }],
      ['a delete', { kind: 'delete', title: 'Remove', paths: [PATH] }],
      ['a move', { kind: 'move', title: 'Move', paths: [PATH, '/repo/b.ts'] }],
   ] as Array<[string, ToolCallReport]>)(
      '[H] only an edit reads: %s that carries blocks', async (_name, report) => {
         const files = readOf({ [PATH]: 'file text' });
         const { request } = await askedAbout(
            { ...report, diffBlocks: [create(PATH)], write: 'whole' },
            { lstat: found(), read: files.read },
         );
         expect(files.asked).toEqual([]);
         expect(request).not.toHaveProperty('content');
      },
   );

   it.each([['approves', 'approve'], ['denies', 'deny']])(
      '[H] a call that a rule %s is neither looked up nor read', async (_name, action) => {
         const files = readOf({ [PATH]: 'file text' });
         const fake  = lstatOf({ [PATH]: 'found' });
         const { cx } = await runTurn(
            [{ ...overwriteOf(), id: 'c1' }],
            { lstat: fake.lstat, read: files.read, rules: [{ kind: 'edit', action }] },
         );
         expect(requestsOf(cx)).toHaveLength(0);
         expect(files.asked).toEqual([]);
         expect(fake.asked).toEqual([]);
      },
   );

   it('[H] a call reported after its turn ended is neither read nor shown', async () => {
      let seen: any;
      const driver = createDriverSpy(async (_command: string, options: any) => {
         seen = options;
         return { text: 'ok', sessionId: 'drv', toolCalls: [] };
      });
      const files = readOf({ [PATH]: 'file text' });
      const { cx, turn } = await begin(driver, { lstat: found(), read: files.read });
      await turn;
      await seen.onToolCall(overwriteOf());
      expect(files.asked).toEqual([]);
      expect(requestsOf(cx)).toHaveLength(0);
   });

   it(
      '[H] an edit that governance could not evaluate falls back to an ask, and is read',
      async () => {
         const files   = readOf({ [PATH]: 'old text' });
         const failing = { evaluateToolCall: () => { throw new Error('evaluation blew up'); } };
         const { request } = await askedAbout(
            overwriteOf(), { lstat: found(), read: files.read, governance: failing },
         );
         expect(files.asked).toHaveLength(1);
         expect(diffsOf(request.content)).toStrictEqual([diffItem('old text', 'new text')]);
      },
   );

   const READS: Array<[string, string, string | Error, string, string[]]> = [
      ['found', 'found', 'abc\n', 'Append', ['abc\n']],
      ['missing, and the file cannot be read', 'ENOENT', fsError('ENOENT'), 'Append', []],
      ['missing, and the file has appeared', 'ENOENT', 'abc\n', 'Append', ['abc\n']],
      ['unjudged, and the file cannot be read', 'EACCES', fsError('EIO'), 'Edit or create', []],
      ['unjudged, and the file can be read', 'EACCES', 'abc\n', 'Edit or create', ['abc\n']],
   ];

   it.each(READS)('[H] an append is read whatever the lookup says: lookup %s',
      async (_name, answer, served, title, shown) => {
         const { request, cx } = await askedAbout(appendOf(), {
            lstat: lstatOf({ [PATH]: answer }).lstat, read: readOf({ [PATH]: served }).read,
         });
         expect(request.title).toBe(`${title} ${PATH}`);
         expect(diffsOf(request.content ?? []).map(item => item.oldText)).toEqual(shown);
         if (0 === shown.length) {
            const code = (served as Error & { code: string }).code;
            expect(linePieces(cx)[1])
               .toStrictEqual({ kind: 'paragraph', text: SENTENCES.unread(code) });
         }
      },
   );

   it('[H] the diff is the file when the ask is made, and a later ask reads again', async () => {
      let reads = 0;
      const read: ReadFile = async () =>
         new TextEncoder().encode(0 === reads++ ? 'first' : 'second');
      const scripted = createScriptedDriver();
      scripted.script([gate({ ...overwriteOf(), id: 'c1' })]);
      scripted.script([gate({ ...overwriteOf(), id: 'c2' })]);
      const first = await begin(scripted.driver, { lstat: found(), read });
      await first.turn;
      const next = createCx();
      await first.agent.prompt({ sessionId: first.sessionId, ...textParam('again') }, next);
      for (const [cx, text, other] of [
         [first.cx, 'first', 'second'], [next, 'second', 'first'],
      ] as const) {
         const [asked] = requestsOf(cx);
         expect(diffsOf(asked.params.toolCall.content)[0].oldText).toBe(text);
         expect(diffsOf(detailsOf(cx)[0].params.update.content)[0].oldText).toBe(text);
         expect(approvalLinesIn(cx)[0]).toContain(text);
         expect(approvalLinesIn(cx)[0]).not.toContain(other);
      }
   });

   it('two blocks on one path in one ask are read once', async () => {
      const files = readOf({ [PATH]: 'old text' });
      const { request } = await askedAbout(
         editWith([create(PATH, 'one'), create(PATH, 'two')], { paths: [PATH], write: 'whole' }),
         { lstat: found(), read: files.read },
      );
      expect(files.asked).toHaveLength(1);
      expect(diffsOf(request.content))
         .toStrictEqual([diffItem('old text', 'one'), diffItem('old text', 'two')]);
   });

   it('several reads run together, in block order', async () => {
      const paths  = ['/repo/a.ts', '/repo/b.ts', '/repo/c.ts'];
      const held   = readHeld();
      const driver = createScriptedDriver();
      driver.script([gate({
         ...editWith(paths.map(path => create(path)), { paths, write: 'whole' }), id: 'c1',
      })]);
      const { turn, cx } = await begin(driver.driver, { lstat: found(...paths), read: held.read });
      await vi.waitFor(() => expect(held.asked.map(each => each.path)).toEqual(paths));
      held.release();
      await turn;
      expect(requestsOf(cx)).toHaveLength(1);
   });

   it('[H] a big file is not read whole, and an append reads only its end', async () => {
      const files = readOf({ [PATH]: { size: 1024 ** 3 } });
      await askedAbout(overwriteOf(), { lstat: found(), read: files.read });
      await askedAbout(appendOf(), { lstat: found(), read: files.read });
      expect(files.asked).toStrictEqual([
         { path: PATH, part: 'whole', limit: 262_145 },
         { path: PATH, part: 'end', limit: 262_145 },
      ]);
   });

   describe('the order, and an abort that comes first', () => {
      /** An overwrite whose lookup is held, so the read has not started. */
      async function held() {
         const lookup  = lstatHeld('found');
         const files   = readOf({ [PATH]: 'old text' });
         const driver  = createScriptedDriver();
         driver.script([
            call({ id: 'c1', kind: 'edit', title: 'Edit a.ts' }),
            gate({ ...overwriteOf(), id: 'c1' }),
         ]);
         const started = await begin(driver.driver, { lstat: lookup.lstat, read: files.read });
         await vi.waitFor(() => expect(lookup.asked).toContain(PATH));
         return { ...started, lookup, files };
      }

      it('[H] no read starts before the lookup it needs has answered', async () => {
         const { lookup, files, turn } = await held();
         await flush();
         expect(files.asked).toEqual([]);
         lookup.release();
         await turn;
         expect(files.asked).toHaveLength(1);
      });

      it('[H] a turn aborted before the read starts reads nothing and shows nothing', async () => {
         const { lookup, files, turn, agent, sessionId, cx } = await held();
         await agent.cancel({ sessionId });
         await expect(turn).resolves.toEqual({ stopReason: 'cancelled' });
         lookup.release();
         await flush();
         expect(files.asked).toEqual([]);
         expect(detailsOf(cx)).toHaveLength(0);
         expect(requestsOf(cx)).toHaveLength(0);
      });
   });
});

describe('with real files and the default wiring', () => {
   const real = () => ({ lstat: undefined, read: undefined, cwd: dirOf() });

   /** A file in the temp folder; returns its path. */
   const put = (name: string, content: string | Uint8Array) => fileWith(content, name);

   it('[H] an overwrite of a real file shows its text, character for character', async () => {
      const text = '\uFEFFcaf\u00e9 \u65e5\u672c \u{1F600}\r\n```\ttab  \n';
      const path = put('a.txt', text);
      const { request } = await askedAbout(overwriteOf(path), real());
      expect(request.title).toBe(`Overwrite ${path}`);
      expect(diffsOf(request.content))
         .toStrictEqual([{ type: 'diff', path, oldText: text, newText: 'new text' }]);
   });

   it('[H] an empty real file is an overwrite with an empty old text', async () => {
      const path = put('empty.txt', '');
      const { request } = await askedAbout(overwriteOf(path), real());
      expect(request.title).toBe(`Overwrite ${path}`);
      expect(diffsOf(request.content))
         .toStrictEqual([{ type: 'diff', path, oldText: '', newText: 'new text' }]);
   });

   it(
      'a relative path is read from the working folder, and the block carries the resolved path',
      async () => {
         const path = put('rel.txt', 'relative text');
         const { request } = await askedAbout(overwriteOf('rel.txt'), real());
         expect(request.title).toBe('Overwrite rel.txt');
         expect(diffsOf(request.content)).toStrictEqual([
            { type: 'diff', path, oldText: 'relative text', newText: 'new text' },
         ]);
      },
   );

   it('a symbolic link is read through, and shown as the link\'s path', async () => {
      const target = put('target.txt', 'target text');
      const link   = join(dirOf(), 'link.txt');
      symlinkSync(target, link);
      const { request } = await askedAbout(overwriteOf(link), real());
      expect(request.title).toBe(`Overwrite ${link}`);
      expect(diffsOf(request.content)).toStrictEqual([
         { type: 'diff', path: link, oldText: 'target text', newText: 'new text' },
      ]);
   });

   const UNSHOWN: Array<[string, () => string, string, string]> = [
      ['a binary file', () => put('bin.dat', Buffer.from('a\0b')),
         SENTENCES.binary(), SENTENCES.binary()],
      ['a file over 262,144 bytes', () => put('big.txt', 'a'.repeat(262_145)),
         SENTENCES.large(), SENTENCES.largeEnd()],
   ];

   it.each(UNSHOWN)(
      '[H] %s says why, for an overwrite and for an append',
      async (_name, make, whole, end) => {
         const path = make();
         const over = await askedAbout(overwriteOf(path), real());
         expect(over.request).not.toHaveProperty('content');
         expect(linePieces(over.cx)[1]).toStrictEqual({ kind: 'paragraph', text: whole });
         const added = await askedAbout(appendOf(path), real());
         expect(added.request).not.toHaveProperty('content');
         expect(linePieces(added.cx)[1]).toStrictEqual({ kind: 'paragraph', text: end });
      },
   );

   describe.each(['an overwrite', 'an append'] as const)(
      '%s of a file that cannot be read',
      kind => {
         const report = (path: string) =>
            'an overwrite' === kind ? overwriteOf(path) : appendOf(path);
         const sentenceOf = async (path: string) =>
            linePieces((await askedAbout(report(path), real())).cx)[1];

         it('[H] a directory says EISDIR, and the ask is made', async () => {
            const path = join(dirOf(), 'folder');
            mkdirSync(path);
            expect(await sentenceOf(path))
               .toStrictEqual({ kind: 'paragraph', text: SENTENCES.unread('EISDIR') });
         });

         it('[H] a dangling symbolic link says ENOENT', async () => {
            const path = join(dirOf(), 'dangling');
            symlinkSync(join(dirOf(), 'nowhere'), path);
            expect(await sentenceOf(path))
               .toStrictEqual({ kind: 'paragraph', text: SENTENCES.unread('ENOENT') });
         });

         it.skipIf(AS_ROOT)('[H] a file with mode 000 says EACCES', async () => {
            const path = put('locked.txt', 'secret');
            chmodSync(path, 0);
            expect(await sentenceOf(path))
               .toStrictEqual({ kind: 'paragraph', text: SENTENCES.unread('EACCES') });
         });

         it.skipIf(ON_WINDOWS)(
            '[H] a named pipe says ENXIO, and the ask does not wait',
            async () => {
               const path = join(dirOf(), 'pipe');
               execFileSync('mkfifo', [path]);
               expect(await sentenceOf(path))
                  .toStrictEqual({ kind: 'paragraph', text: SENTENCES.unread('ENXIO') });
            },
         );
      },
   );

   it.each([
      ['allowed', createCx()],
      ['rejected', createCx({ permission: reject })],
      ['cancelled', createCx({ permission: { outcome: 'cancelled' } })],
   ])(
      '[H] the read changes neither the bytes nor the modification time: the ask is %s',
      async (_name, cx) => {
         const path   = put('kept.txt', lines(1, 20));
         const before = statSync(path);
         await askedAbout(appendOf(path), { ...real(), cx });
         await askedAbout(overwriteOf(path), { ...real(), cx });
         const after = statSync(path);
         expect(after.mtimeMs).toBe(before.mtimeMs);
         expect(after.size).toBe(before.size);
         expect(await wholeOf(path)).toStrictEqual({ text: lines(1, 20) });
      },
   );

   it(
      '[H] an append shows the last 5 lines of a real file, and never the line before them',
      async () => {
         const path = put('long.txt', `CANARY-LINE-ONE-2b3c\n${lines(2, 20)}`);
         const { request, cx, logger } = await askedAbout(appendOf(path, 'more'), real());
         const last = lines(16, 20);
         expect(diffsOf(request.content)).toStrictEqual([
            { type: 'diff', path, oldText: last, newText: `${last}\nmore` },
         ]);
         expect(JSON.stringify([cx.calls, logger.entries])).not.toContain('CANARY-LINE-ONE-2b3c');
      },
   );
});
