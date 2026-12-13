/**
 * The only code that opens a file for the service, and the rules for how much of it is shown. The
 * service reads a file to show the user what an edit will change and for nothing else, so every
 * read here only reads, ends on any path an agent can name, and reports a failure by its code
 * alone: no error message and no file text leaves this module except as the text to display.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/** The most of a file that is shown, in bytes (256 KiB). One constant, so it is easy to lower. */
export const READ_CAP_BYTES = 262_144;

/** How many of the last lines of a file an append shows. */
export const EXCERPT_LINES = 5;

/** The whole file from its start, or its last bytes. */
export type Part = 'whole' | 'end';

/** Gives at most `limit` bytes of the file at `path`, or rejects. The file system's is `readFileBytes`. */
export type ReadFile = (path: string, part: Part, limit: number) => Promise<Uint8Array>;

/** Why a file's text is not shown: it is binary, it is larger than the cap, or it could not be read. */
export type NotShown = 'binary' | 'large' | 'unread';

/** The text to show, or the reason it is not shown (and the system's code, for a failed read). */
export type CurrentText = { text: string } | { reason: NotShown; code?: string };

const NEWLINE = 0x0A;

/** A system code such as `EACCES`: short, upper case, and so safe to put in a sentence. */
const CODE = /^[A-Z][A-Z0-9_]{1,31}$/;

/** The code of a failure when it is a system code, else nothing. The message is never used. */
export function errorCode(failure: unknown): string | undefined {
   const code = (failure as { code?: unknown } | null | undefined)?.code;
   return 'string' === typeof code && CODE.test(code) ? code : undefined;
}

/** The failure of a path that is not a regular file, with the code `open` gives for its kind. */
const notRegular = (code: 'EISDIR' | 'ENXIO') => Object.assign(new Error('not a regular file'), { code });

/**
 * The file system's `ReadFile`. It opens the file read-only, and without waiting (`O_NONBLOCK`), so
 * a named pipe does not hold the turn. It asks the open handle what the file is before it reads,
 * so a directory, a pipe or a device is refused unread. A symbolic link is followed. It reads in a
 * loop that ends at `limit` or at the end of the file, so a file that keeps growing is cut at the
 * limit. The handle is always closed.
 */
export const readFileBytes: ReadFile = async (path, part, limit) => {
   const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
   try {
      const stats = await handle.stat();
      if (!stats.isFile()) { throw notRegular(stats.isDirectory() ? 'EISDIR' : 'ENXIO'); }
      const start  = 'end' === part ? Math.max(0, stats.size - limit) : 0;
      const buffer = Buffer.allocUnsafe(limit);
      let total = 0;
      while (total < limit) {
         const { bytesRead } = await handle.read(buffer, total, limit - total, start + total);
         if (0 === bytesRead) { break; }
         total += bytesRead;
      }
      return buffer.subarray(0, total);
   }
   finally { await handle.close().catch(() => undefined); }
};

/**
 * The last `EXCERPT_LINES` lines of `bytes`, or nothing when `bytes` do not reach back that far and
 * are all the service asked for (so the start of the file may not be among them). A line ends at
 * `\n` and only at `\n`. A file that ends in `\n` has no empty line after it, so its last line ends
 * one `\n` earlier. The excerpt starts just after a `\n`, so a character cut by the start of the
 * bytes is never in it.
 */
function lastLines(bytes: Uint8Array, limit: number): Uint8Array | undefined {
   const wanted = EXCERPT_LINES + (NEWLINE === bytes[bytes.length - 1] ? 1 : 0);
   let found = 0;
   for (let at = bytes.length - 1; 0 <= at; at--) {
      if (NEWLINE === bytes[at]) {
         found++;
         if (wanted === found) { return bytes.subarray(at + 1); }
      }
   }
   return bytes.length < limit ? bytes : undefined;
}

/**
 * A `ReadFile` that remembers what it was given for each path and part, the failure too, so one
 * ask reads a path once for a part. A throw before it returns is a rejection.
 */
export function onceRead(read: ReadFile): ReadFile {
   const answers = new Map<string, Promise<Uint8Array>>();
   return (path, part, limit) => {
      const key = `${part}:${path}`;
      let answer = answers.get(key);
      if (undefined === answer) {
         answer = new Promise(resolve => resolve(read(path, part, limit)));
         answers.set(key, answer);
      }
      return answer;
   };
}

/** Strict, and keeping a byte order mark: the text is the file's, character for character. */
const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The bytes as text: too large past the cap, binary with a NUL byte or invalid UTF-8. */
function shown(bytes: Uint8Array): CurrentText {
   if (READ_CAP_BYTES < bytes.length) { return { reason: 'large' }; }
   if (bytes.includes(0)) { return { reason: 'binary' }; }
   try { return { text: DECODER.decode(bytes) }; }
   catch { return { reason: 'binary' }; }
}

/**
 * The current text of a file, for display: the whole file, or the last lines of it. Asks `read`
 * once, for one byte over the cap so a part that is one byte too large is seen. Never rejects and
 * never throws: a reader that fails in any way, or gives anything but bytes, is `unread`, with the
 * system's code when it has one. A part that is both too large and binary is too large, because
 * nothing is read past the cap.
 */
export async function currentText(read: ReadFile, path: string, part: Part): Promise<CurrentText> {
   const limit = READ_CAP_BYTES + 1;
   let bytes: unknown;
   try { bytes = await read(path, part, limit); }
   catch (failure) {
      const code = errorCode(failure);
      return undefined === code ? { reason: 'unread' } : { reason: 'unread', code };
   }
   if (!(bytes instanceof Uint8Array)) { return { reason: 'unread' }; }
   if (limit < bytes.length) { return { reason: 'large' }; }
   if ('whole' === part) { return shown(bytes); }
   const last = lastLines(bytes, limit);
   return undefined === last ? { reason: 'large' } : shown(last);
}
