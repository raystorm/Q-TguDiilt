/**
 * Which diffs an ask sends, and the content that carries them. The service never reads a file and
 * never builds a diff of its own: it passes on the blocks the driver reported, and leaves out only
 * a block that claims a new file where `lstat` finds one. It lives apart from `ask-title.ts`
 * because that file is about the title and the text of the line.
 */
import type { ToolCallContent } from '@agentclientprotocol/sdk';
import type { DiffBlock, ToolCallReport } from '../../drivers/governed-driver.js';
import { Lstat, isText, presence } from './ask-title.js';

/** What the agent's title is called in the content of an ask. */
const AGENT_TITLE = 'Agent\'s description: ';

/**
 * The blocks an ask sends, in order. Only an edit has any. A block with no old text claims a new
 * file; it is left out when its own path is found, and sent for any other answer (missing, a path
 * that cannot be judged, a failed lookup). The lookups run together. An old text left out is read
 * as none. Never rejects.
 */
export async function sendableBlocks(report: ToolCallReport, lstat: Lstat): Promise<DiffBlock[]> {
   if ('edit' !== report.kind) { return []; }
   const blocks = (report.diffBlocks ?? []).map(
      ({ path, oldText, newText }): DiffBlock => ({ path, oldText: oldText ?? null, newText }),
   );
   const held = await Promise.all(blocks.map(async block =>
      null === block.oldText && 'found' === await presence(block.path, lstat)));
   return blocks.filter((_block, index) => !held[index]);
}

/**
 * The content of an ask that has blocks to send: the agent's title as a labelled text block when it
 * has any text, then each block as a diff. None for an ask with nothing to send.
 */
export function askContent(report: ToolCallReport, blocks: DiffBlock[]): ToolCallContent[] | undefined {
   if (0 === blocks.length) { return undefined; }
   const content: ToolCallContent[] = [];
   if (isText(report.title)) {
      content.push({ type: 'content', content: { type: 'text', text: `${AGENT_TITLE}${report.title}` } });
   }
   for (const { path, oldText, newText } of blocks) {
      content.push({ type: 'diff', path, oldText, newText });
   }
   return content;
}
