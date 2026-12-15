/**
 * Which diffs an ask sends, the sentences that say why one is not shown or that a line break was
 * assumed, and the content that carries the group of sentences and the diffs. The service builds
 * a diff only from what it can show: the blocks the driver reported that have an old text, passed
 * on as they are, and, for a block with no old text, the file as it is now, read for display only
 * (the whole file of an overwrite, the last lines of an append). When the old text cannot be
 * shown it sends no block, and one fixed sentence says why: it never claims a new file for a file
 * that could not be judged. It lives apart from `ask-title.ts` because that file is about the
 * title and the text of the line.
 */
import type { ToolCallContent } from '@agentclientprotocol/sdk';
import type { AppendJoin, DiffBlock, ToolCallReport } from '../../drivers/governed-driver.js';
import {
   Lstat, codeSpan, isText, isUrlPath, lookup, resolvedPath, usablePaths,
} from './ask-title.js';
import {
   type NotShown, type Part, READ_CAP_BYTES, type ReadFile, currentText,
} from './read-file.js';

/** What the agent's title is called in the content of an ask. */
const AGENT_TITLE = 'Agent\'s description: ';

/**
 * What a block needs of the file system: a lookup, the reader, and the folder a relative path is
 * in.
 */
export interface Files {
   lstat: Lstat;
   read:  ReadFile;
   cwd:   string;
}

/**
 * The join of a driver that gives none: nothing before the text after a newline, else a new line.
 */
const ASSUMED_JOIN: AppendJoin = { afterNewline: '', otherwise: '\n' };

/** The reasons that have a sentence. */
type Why = 'binary' | 'large' | 'largeEnd' | 'unread' | 'url' | 'joined';

/** The words after the colon of each sentence. The service writes them, never the agent. */
const REASONS: Record<Why, (code?: string) => string> = {
   binary:   () => 'the file is binary.',
   large:    () => `the file is larger than ${READ_CAP_BYTES / 1024} KiB.`,
   largeEnd: () => `the end of the file is larger than ${READ_CAP_BYTES / 1024} KiB.`,
   unread:   code => `the file could not be read${undefined === code ? '' : ` (${code})`}.`,
   url:      () => 'the path is a URL, which is not read.',
   joined:   () => 'the new text is shown on a new line, with no empty line before it. '
      + 'The agent may join it differently.',
};

/** The reason a read gave for not showing the text, as a sentence's reason. */
function whyOf(reason: NotShown, part: Part): Why {
   if ('binary' === reason) { return 'binary'; }
   if ('large' === reason) { return 'end' === part ? 'largeEnd' : 'large'; }
   return 'unread';
}

/** One block's share of an ask: the block to send, the sentences it gives, or both. */
interface Shown {
   block?:   DiffBlock;
   notShown: string[];
   joined:   string[];
}

/**
 * The blocks an ask sends, the sentences for those it cannot show, and the sentences for a line
 * break it assumed, each in block order. Only an edit has any. Each block is judged by its own
 * path, resolved against the working folder:
 * - a block with an old text (`''` included) is sent as given: it needs no lookup and no read;
 * - a block with no old text on a URL path is not sent, and the sentence says the path is a URL;
 * - an append is read whatever the lookup says: its block is the last lines of the file, then the
 *   join, then the added text. A driver that gives no join is shown with an assumed one, and the
 *   sentence says so;
 * - any other block with no old text is judged by the lookup: found is read whole and shown with
 *   its text (an empty file gives `''`, never a create claim); missing is the create claim; a path
 *   that could not be judged is not sent, and the sentence names the lookup's code.
 * The lookups run together, then the reads run together. Never rejects.
 */
export async function sendableBlocks(
   report: ToolCallReport, files: Files,
): Promise<{ blocks: DiffBlock[]; notShown: string[]; joined: string[] }> {
   if ('edit' !== report.kind) { return { blocks: [], notShown: [], joined: [] }; }
   const { lstat, read, cwd } = files;
   const given = (report.diffBlocks ?? []).map(
      ({ path, oldText, newText }): DiffBlock => ({ path, oldText: oldText ?? null, newText }),
   );
   const append = 'append' === report.write;
   // A path is named in a sentence only when the ask has more than one path.
   const several = 1 < new Set([...usablePaths(report), ...given.map(block => block.path)]).size;
   const say = (why: Why, path: string, code?: string) => {
      const label = 'joined' === why ? 'Line break assumed' : 'Current content not shown';
      return `${label}${several ? ` for ${codeSpan(path)}` : ''}: ${REASONS[why](code)}`;
   };

   const looked = await Promise.all(given.map(block =>
      null === block.oldText && !append && !isUrlPath(block.path)
         ? lookup(block.path, lstat, cwd) : undefined));

   const shown = await Promise.all(given.map(async (block, at): Promise<Shown> => {
      const path = resolvedPath(block.path, cwd);
      if (null !== block.oldText) {
         return { block: { ...block, path }, notShown: [], joined: [] };
      }
      if (isUrlPath(block.path)) { return { notShown: [say('url', block.path)], joined: [] }; }
      if (append) {
         const current = await currentText(read, path, 'end');
         if (!('text' in current)) {
            const why = say(whyOf(current.reason, 'end'), block.path, current.code);
            return { notShown: [why], joined: [] };
         }
         const { text } = current;
         const join     = report.appendJoin ?? ASSUMED_JOIN;
         const after    = text.endsWith('\n') ? join.afterNewline : join.otherwise;
         return {
            block:    { path, oldText: text, newText: `${text}${after}${block.newText}` },
            notShown: [],
            joined:   undefined === report.appendJoin ? [say('joined', block.path)] : [],
         };
      }
      const judged = looked[at];
      if ('missing' === judged?.answer) {
         return { block: { ...block, path }, notShown: [], joined: [] };
      }
      if ('found' !== judged?.answer) {
         return { notShown: [say('unread', block.path, judged?.code)], joined: [] };
      }
      const current = await currentText(read, path, 'whole');
      return 'text' in current
         ? {
            block:    { path, oldText: current.text, newText: block.newText },
            notShown: [], joined: [],
         }
         : {
            notShown: [say(whyOf(current.reason, 'whole'), block.path, current.code)], joined: [],
         };
   }));
   return {
      blocks:   shown.flatMap(each => undefined === each.block ? [] : [each.block]),
      notShown: shown.flatMap(each => each.notShown),
      joined:   shown.flatMap(each => each.joined),
   };
}

/**
 * The content of an ask: the group of sentences as one text block, then, when there are blocks to
 * send, the agent's title as a labelled text block (when it has any text) and each block as a
 * diff. None for an ask with no group and nothing to send.
 */
export function askContent(
   report: ToolCallReport, blocks: DiffBlock[], group: string | undefined,
): ToolCallContent[] | undefined {
   const content: ToolCallContent[] = [];
   if (undefined !== group) {
      content.push({ type: 'content', content: { type: 'text', text: group } });
   }
   if (0 < blocks.length && isText(report.title)) {
      content.push({ type: 'content', content: { type: 'text', text: `${AGENT_TITLE}${report.title}` } });
   }
   for (const { path, oldText, newText } of blocks) {
      content.push({ type: 'diff', path, oldText, newText });
   }
   return 0 < content.length ? content : undefined;
}
