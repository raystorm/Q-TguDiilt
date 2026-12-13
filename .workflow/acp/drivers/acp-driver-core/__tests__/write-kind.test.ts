import { describe, it, expect, vi } from 'vitest';
import { evaluateToolCall } from '../../../governance/engine.js';
import type { GovernanceConfig } from '../../../governance/types.js';
import type { AppendJoin, DiffBlock, ToolCallReport } from '../../governed-driver.js';
import type { AcpPolicy } from '../types.js';
import { createDiagnostics, makeDriver } from './acp-driver.helpers.js';
import {
   APPROVE_BY_DEFAULT, ASK_BY_DEFAULT, MAPPED, ONE_BLOCK, ONE_DIFF, ONE_ENTRY, RAW_INPUT, approve,
   mappingOf, playTurn, runTurn,
} from './permissions.helpers.js';

/** What Kiro puts before the added text, as a driver reports it. */
const JOIN: AppendJoin = { afterNewline: '\n', otherwise: '\n\n' };

/** How the agent is answered when the handler approves. */
const ALLOWED = { outcome: 'selected', optionId: 'allow' };

/** A write method that returns `result` and keeps its calls. */
const writeMethod = (result: unknown) =>
   vi.fn((_rawInput: unknown, _meta: unknown): unknown => result);

/** A method that throws `thrown`. */
const throwing = (thrown: unknown) => () => { throw thrown; };

/**
 * One edit call and its request, on a driver whose policy is `policy`. `fields` adds to what the stream
 * announces. Returns what the handler saw and how the agent was answered.
 */
async function editTurn(policy: AcpPolicy | undefined, fields: object = {}) {
   const { reports, scripted } = await runTurn(async ({ call, ask }) => {
      await call({
         toolCallId: 'w', kind: 'edit', title: 'Edit a', locations: [{ path: '/r/a.ts' }], rawInput: RAW_INPUT,
         ...fields,
      });
      return ask({ toolCallId: 'w' });
   }, approve, policy);
   return { reports, report: reports[0], answer: scripted.result.outcome };
}

describe('write kind: the core reports what the write method says', () => {
   it.each<[string, unknown, unknown]>([
      ['replace', { write: 'replace' },                  undefined],
      ['whole',   { write: 'whole' },                    undefined],
      ['append',  { write: 'append', appendJoin: JOIN }, JOIN],
   ])('[H] a write of %s is reported as the method gives it, and only an append has a join',
      async (write, says, join) => {
         const { report } = await editTurn({ writeOf: writeMethod(says) });
         expect(report.write).toBe(write);
         expect(report.appendJoin).toStrictEqual(join);
         expect('appendJoin' in report).toBe(undefined !== join);
      },
   );

   it.each<[string, unknown]>([
      ['a write of Append',             { write: 'Append', appendJoin: JOIN }],
      ['a write of APPEND',             { write: 'APPEND', appendJoin: JOIN }],
      ['a write of overwrite',          { write: 'overwrite', appendJoin: JOIN }],
      ['a write of delete',             { write: 'delete', appendJoin: JOIN }],
      ['an empty write',                { write: '', appendJoin: JOIN }],
      ['a write with a space before',   { write: ' replace', appendJoin: JOIN }],
      ['a write with a space after',    { write: 'whole ', appendJoin: JOIN }],
      ['a number as the write',         { write: 42, appendJoin: JOIN }],
      ['null as the write',             { write: null, appendJoin: JOIN }],
      ['no write',                      { write: undefined, appendJoin: JOIN }],
      ['a list as the write',           { write: ['append'], appendJoin: JOIN }],
      ['another key than write',        { kind: 'append', appendJoin: JOIN }],
      ['an empty object',               {}],
      ['a string',                      'append'],
      ['a number',                      42],
      ['null',                          null],
      ['undefined',                     undefined],
      ['a list',                        ['append']],
   ])('[H] %s gives no write and no join, and the call is answered as before', async (_label, says) => {
      const { reports, report, answer } = await editTurn({ writeOf: writeMethod(says) });
      expect(reports).toHaveLength(1);
      expect(report).not.toHaveProperty('write');
      expect(report).not.toHaveProperty('appendJoin');
      expect(answer).toEqual(ALLOWED);
   });

   const EMPTY_JOIN: AppendJoin = { afterNewline: '', otherwise: '' };

   it.each<[string, unknown, AppendJoin | undefined]>([
      ['a good join',                     JOIN,                                         JOIN],
      ['a join of two empty strings',     EMPTY_JOIN,                                   EMPTY_JOIN],
      ['a join with no otherwise',        { afterNewline: '\n' },                       undefined],
      ['a join with no afterNewline',     { otherwise: '\n\n' },                        undefined],
      ['a number as afterNewline',        { afterNewline: 1, otherwise: '\n\n' },       undefined],
      ['null and undefined as the parts', { afterNewline: null, otherwise: undefined }, undefined],
      ['a string',                        '\n\n',                                       undefined],
      ['a list',                          ['\n', '\n\n'],                               undefined],
      ['null',                            null,                                         undefined],
      ['undefined',                       undefined,                                    undefined],
      ['a join with an extra field',      { ...JOIN, extra: 'x' },                      JOIN],
   ])('[H] an append with %s reports the write, and the join only when both parts are strings',
      async (_label, join, kept) => {
         const { report } = await editTurn({ writeOf: writeMethod({ write: 'append', appendJoin: join }) });
         expect(report.write).toBe('append');
         expect(report.appendJoin).toStrictEqual(kept);
         expect('appendJoin' in report).toBe(undefined !== kept);
      },
   );

   it.each(['replace', 'whole'])('[H] a join that comes with a write of %s is dropped', async write => {
      const { report } = await editTurn({ writeOf: writeMethod({ write, appendJoin: JOIN }) });
      expect(report.write).toBe(write);
      expect(report).not.toHaveProperty('appendJoin');
   });
});

describe('write kind: when the write method is called', () => {
   it('[H] it gets the stream\'s raw input and the request\'s own _meta, once for the request', async () => {
      const writeOf = writeMethod(undefined);
      const meta    = { kiro: { toolId: 'fs_append' } };
      await runTurn(async ({ call, update, ask }) => {
         await call({
            toolCallId: 'e', kind: 'edit', rawInput: RAW_INPUT, _meta: { kiro: { toolId: 'on-the-stream' } },
         });
         await update({ toolCallId: 'e', status: 'pending', title: 'Edit a' });
         await ask({ toolCallId: 'e', _meta: { kiro: { toolId: 'on-the-call' } } }, undefined, meta);
      }, approve, { writeOf });
      expect(writeOf.mock.calls).toEqual([[RAW_INPUT, meta]]);
   });

   it('a request with no _meta gives the method nothing for it', async () => {
      const writeOf = writeMethod(undefined);
      await editTurn({ writeOf });
      expect(writeOf.mock.calls).toEqual([[RAW_INPUT, undefined]]);
   });

   it('[H] it is not asked for a stream update, only for a permission request', async () => {
      const writeOf = writeMethod(undefined);
      await runTurn(async ({ call, update }) => {
         await call({ toolCallId: 'e', kind: 'edit', rawInput: RAW_INPUT });
         await update({ toolCallId: 'e', status: 'pending', rawInput: RAW_INPUT });
      }, approve, { writeOf });
      expect(writeOf).not.toHaveBeenCalled();
   });

   it('it is asked once for each request', async () => {
      const writeOf = writeMethod(undefined);
      await runTurn(async ({ call, ask }) => {
         await call({ toolCallId: 'e1', kind: 'edit', rawInput: RAW_INPUT });
         await call({ toolCallId: 'e2', kind: 'edit', rawInput: RAW_INPUT });
         await ask({ toolCallId: 'e1' });
         await ask({ toolCallId: 'e2' });
      }, approve, { writeOf });
      expect(writeOf).toHaveBeenCalledTimes(2);
   });
});

describe('write kind: a write method that throws', () => {
   it.each<[string, string, (canary: string) => unknown]>([
      ['an Error', 'CANARY-write-throws-error-7f3a',  canary => new Error(canary)],
      ['a string', 'CANARY-write-throws-string-7f3a', canary => canary],
   ])('[H] %s gives no write and no join, and nothing it says is logged or recorded',
      async (_label, canary, thrownFor) => {
         const diagnostics = createDiagnostics();
         const policy: AcpPolicy = { writeOf: throwing(thrownFor(canary)) };
         const { driver, agents, logger } = makeDriver(1, undefined, policy, undefined, diagnostics);
         const { result, reports, scripted } = await playTurn(driver, agents[0], async ({ call, ask }) => {
            await call({
               toolCallId: 'e', kind: 'edit', locations: [{ path: '/r/a.ts' }], rawInput: RAW_INPUT,
            });
            return ask({ toolCallId: 'e' });
         });
         expect(reports).toHaveLength(1);
         expect(reports[0]).not.toHaveProperty('write');
         expect(reports[0]).not.toHaveProperty('appendJoin');
         expect(scripted.result.outcome).toEqual(ALLOWED);
         const everything = [
            result, logger.debug.mock.calls, logger.info.mock.calls, logger.warn.mock.calls,
            logger.error.mock.calls, diagnostics.records,
         ];
         expect(JSON.stringify(everything)).not.toContain(canary);
      },
   );

   it.each<[string, object, DiffBlock[]]>([
      ['the agent\'s own block when it sent one', { content: [ONE_ENTRY] }, [ONE_BLOCK]],
      ['the mapping when it sent none',           {},                       [MAPPED]],
   ])('[H] the blocks are as for no write: %s', async (_label, fields, blocks) => {
      const policy: AcpPolicy = { writeOf: throwing(new Error('x')), diffBlocksOf: mappingOf([MAPPED]) };
      const { report } = await editTurn(policy, fields);
      expect(report.diffBlocks).toStrictEqual(blocks);
   });
});

describe('write kind: the blocks of each write', () => {
   const APPEND = { write: 'append', appendJoin: JOIN };
   const BAD    = { ...MAPPED, path: ' ' };

   it('[H] the write is reported when the agent\'s own blocks win', async () => {
      const mapping = mappingOf([MAPPED]);
      const { report } = await editTurn(
         { writeOf: writeMethod({ write: 'replace' }), diffBlocksOf: mapping }, { content: [ONE_ENTRY] },
      );
      expect(report.write).toBe('replace');
      expect(report.diffBlocks).toStrictEqual([ONE_BLOCK]);
      expect(mapping).not.toHaveBeenCalled();
   });

   it.each<[string, boolean, AcpPolicy['diffBlocksOf'], DiffBlock[] | undefined]>([
      ['own block, the mapping gives one',           true,  mappingOf([MAPPED]),       [MAPPED]],
      ['own block, the mapping gives nothing',       true,  mappingOf(undefined),      undefined],
      ['own block, the mapping throws',              true,  throwing(new Error('x')),  undefined],
      ['no own block, the mapping gives one',        false, mappingOf([MAPPED]),       [MAPPED]],
      ['own block, the mapping gives a bad one too', true,  mappingOf([BAD, MAPPED]),  [MAPPED]],
   ])('[H] an append uses the mapped blocks and never the agent\'s: %s', async (_label, own, mapping, blocks) => {
      const { report } = await editTurn(
         { writeOf: writeMethod(APPEND), diffBlocksOf: mapping }, own ? { content: [ONE_ENTRY] } : {},
      );
      expect(report.write).toBe('append');
      expect(report.diffBlocks).toStrictEqual(blocks);
      expect('diffBlocks' in report).toBe(undefined !== blocks);
   });

   it.each<[string, unknown, boolean, DiffBlock[]]>([
      ['a replace with the agent\'s own block', { write: 'replace' }, true,  [ONE_BLOCK]],
      ['a whole-file write with none',          { write: 'whole' },   false, [MAPPED]],
      ['no write with the agent\'s own block',  undefined,            true,  [ONE_BLOCK]],
      ['no write with none',                    undefined,            false, [MAPPED]],
   ])('%s: the block rule is the one there was', async (_label, says, own, blocks) => {
      const { report } = await editTurn(
         { writeOf: writeMethod(says), diffBlocksOf: mappingOf([MAPPED]) }, own ? { content: [ONE_ENTRY] } : {},
      );
      expect(report.diffBlocks).toStrictEqual(blocks);
   });
});

describe('write kind: the write, the join and the mapped blocks are display only', () => {
   const WRITES: Array<[string, unknown]> = [
      ['a replace',          { write: 'replace' }],
      ['a whole-file write', { write: 'whole' }],
      ['an append',          { write: 'append', appendJoin: JOIN }],
      ['no write',           undefined],
   ];
   const CONFIGS: Array<[string, GovernanceConfig, string]> = [
      ['default ask',     ASK_BY_DEFAULT,     'ask'],
      ['default approve', APPROVE_BY_DEFAULT, 'approve'],
      ['a path rule that denies',
         { rules: [{ kind: 'edit', path: '/r', action: 'deny' }], default: 'approve' }, 'deny'],
      ['a path rule that asks',
         { rules: [{ kind: 'edit', path: '/r', action: 'ask' }], default: 'approve' }, 'ask'],
   ];
   const ROWS = WRITES.flatMap(([write, says]) => CONFIGS.map(
      ([label, config, action]): [string, string, unknown, GovernanceConfig, string] =>
         [write, label, says, config, action]));

   /** The report without the three fields that are display only. */
   function withoutDisplayOnly(report: ToolCallReport): ToolCallReport {
      const { diffBlocks, write, appendJoin, ...rest } = report;
      return rest;
   }

   const APPEND_POLICY = () =>
      ({ writeOf: writeMethod({ write: 'append', appendJoin: JOIN }), diffBlocksOf: mappingOf([MAPPED]) });

   it.each(ROWS)('[H] %s under %s changes nothing governance reads',
      async (_write, _config, says, config, action) => {
         const plain  = (await editTurn(undefined)).report;
         const marked = (await editTurn(
            { writeOf: writeMethod(says), diffBlocksOf: mappingOf([MAPPED]) },
         )).report;
         expect(withoutDisplayOnly(marked)).toStrictEqual(plain);
         expect(evaluateToolCall(config, marked)).toStrictEqual(evaluateToolCall(config, plain));
         expect(evaluateToolCall(config, marked).action).toBe(action);
      },
   );

   it('[H] an append\'s mapped block never adds its path to the report\'s paths', async () => {
      const { report } = await editTurn(APPEND_POLICY());
      expect(report.diffBlocks).toStrictEqual([MAPPED]);
      expect(report.paths).toEqual(['/r/a.ts']);
   });

   it('[H] an append with the agent\'s own blocks gives the same diff and paths as before', async () => {
      const plain  = (await editTurn(undefined, { content: [ONE_ENTRY] })).report;
      const marked = (await editTurn(APPEND_POLICY(), { content: [ONE_ENTRY] })).report;
      expect(marked.diff).toBe(ONE_DIFF);
      expect(marked.diff).toBe(plain.diff);
      expect(marked.paths).toEqual(plain.paths);
   });
});

describe('write kind: no write method, no field', () => {
   it.each<[string, AcpPolicy | undefined]>([
      ['a policy with only the block mapping', { diffBlocksOf: mappingOf([MAPPED]) }],
      ['a policy with nothing',                {}],
      ['no policy',                            undefined],
   ])('[H] with %s the report has neither a write nor a join, whatever the raw input holds',
      async (_label, policy) => {
         const rawInput = { ...RAW_INPUT, write: 'append', appendJoin: JOIN };
         const { report } = await editTurn(policy, { rawInput });
         expect(report).not.toHaveProperty('write');
         expect(report).not.toHaveProperty('appendJoin');
         expect(report.rawInput).toStrictEqual(rawInput);
      },
   );
});
