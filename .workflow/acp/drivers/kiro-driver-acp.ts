/**
 * The Kiro driver: the shared ACP driver core, launched as Kiro's V3 ACP
 * server. Everything that is specific to Kiro is in this file: the launch
 * command line, the check that the server is V3, and the diff of the two
 * tools that write a file. The core has no Kiro code.
 */
import type { InitializeResponse } from '@agentclientprotocol/sdk';
import type { Diagnostics } from '../shared/diagnostic-log.js';
import type { Logger } from '../shared/logger.js';
import { createAcpDriver } from './acp-driver-core/acp-driver.js';
import { spawnAgent } from './acp-driver-core/connect.js';
import type { AcpPolicy, Connect } from './acp-driver-core/types.js';
import type { DiffBlock, Driver } from './governed-driver.js';

/** The Kiro CLI executable, found on PATH. */
export const KIRO_COMMAND = 'kiro-cli';

/**
 * V3 server, and the CLI's own login, so that the agent never asks this client for
 * a token. Never a flag that pre-approves tool calls (`--trust-all-tools`,
 * `--trust-tools`): the agent must ask, so that governance sees every call.
 */
export const KIRO_ARGS: readonly string[] = ['acp', '--agent-engine=v3', '--auth-method=cli'];

/** Tested with this version. Not a requirement. */
const KIRO_TESTED_VERSION = '2.22.0';

const V3_REQUIRED =
   'kiro-cli did not report the V3 ACP server, which this service requires. ' +
   `Update kiro-cli to a version that supports "${KIRO_COMMAND} ${KIRO_ARGS.join(' ')}" ` +
   `(tested with ${KIRO_TESTED_VERSION}), then try again.`;

/**
 * Kiro's V3 server lists its extension methods and a session list capability in the
 * `initialize` answer; the legacy server has neither. The version numbers are no
 * help: both generations report protocol version 1.
 */
export function verifyKiroV3(response: InitializeResponse): string | undefined {
   const capabilities = response.agentCapabilities;
   const kiro         = capabilities?._meta?.kiro as { extensionMethods?: unknown } | null | undefined;
   const list         = capabilities?.sessionCapabilities?.list;
   const hasMethods   = Array.isArray(kiro?.extensionMethods);
   const hasList      = 'object' === typeof list && null !== list;
   return hasMethods && hasList ? undefined : V3_REQUIRED;
}

const isPath = (value: unknown): value is string => 'string' === typeof value && '' !== value.trim();
const isText = (value: unknown): value is string => 'string' === typeof value;

/**
 * The diff that Kiro's V3 server does not send before an ask, made from the call's raw input. The tool
 * is named by the request's `_meta` (`kiro.toolId`, exactly): `str_replace` gives the replaced part,
 * `fs_write` the new content with no old text. `fs_append` gives none, because its text is added to the
 * file and a block would say the file becomes that text. Anything else gives nothing. The tool id only
 * picks how the agent's own raw input is shown. Display only. It never throws, whatever it is given.
 */
export function kiroDiffBlocks(rawInput: unknown, meta: unknown): DiffBlock[] | undefined {
   const toolId = (meta as { kiro?: { toolId?: unknown } } | null | undefined)?.kiro?.toolId;
   const input  = 'object' === typeof rawInput && null !== rawInput ? rawInput as Record<string, unknown> : {};
   const { path, oldStr, newStr, text } = input;
   if ('str_replace' === toolId && isPath(path) && isText(oldStr) && isText(newStr)) {
      return [{ path, oldText: oldStr, newText: newStr }];
   }
   if ('fs_write' === toolId && isPath(path) && isText(text)) {
      return [{ path, oldText: null, newText: text }];
   }
   return undefined;
}

/**
 * What this driver checks on the agent: that it is the V3 server, before any session is created, and
 * how it shows an edit that the agent sent no diff for.
 */
export const kiroPolicy: AcpPolicy = { verifyInitialize: verifyKiroV3, diffBlocksOf: kiroDiffBlocks };

/**
 * What the Kiro driver needs from its caller: where to log and record failures, and
 * optionally how to start the process.
 */
export interface KiroDriverDeps {
   /** Starts the `kiro-cli` process. A real child process unless a test passes a fake. */
   connect?:    Connect;
   logger:      Logger;
   /** Where failures of the agent are recorded. */
   diagnostics: Diagnostics;
}

/** A governed driver over `kiro-cli` as Kiro's V3 ACP server. Its name is `kiro`. */
export function createKiroAcpDriver(
   { connect = spawnAgent, logger, diagnostics }: KiroDriverDeps,
): Driver {
   return createAcpDriver({
      name:   'kiro',
      connect,
      launch: { command: KIRO_COMMAND, args: KIRO_ARGS },
      policy: kiroPolicy,
      logger,
      diagnostics,
   });
}

/** The registry's entry point: the Kiro driver, built from the logger and the diagnostic log. */
export function createDriver(
   { logger, diagnostics }: { logger: Logger; diagnostics: Diagnostics },
): Driver
{ return createKiroAcpDriver({ logger, diagnostics }); }
