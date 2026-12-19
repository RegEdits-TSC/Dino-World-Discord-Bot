// `multistream` and `destination` are named exports, NOT properties of the `pino` function:
// in pino's types they live inside `declare namespace pino`, so `pino.multistream(...)` fails
// to typecheck (TS2339) even though it resolves at runtime.
import { pino, multistream, destination } from 'pino';
import { basename } from 'node:path';

// Silent under Vitest so intentional error-path tests keep pristine output; 'info' in production.
const level = process.env.LOG_LEVEL ?? (process.env.VITEST ? 'silent' : 'info');

export class InteractionFailure extends Error {
  constructor(readonly operation: string, readonly stage: 'execute' | 'confirmation' | 'rejection', cause: unknown) {
    super('Interaction failed', { cause });
  }
}

// Read diagnostic data once. Never call an SDK error's getters or stringify its payload.
function ownField(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined;
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; }
  catch { return undefined; }
}

// Unknown channel/message/interaction, rate limits, duplicate acknowledgement,
// access, DM refusal, permissions and invalid form. Arbitrary numbers can be IDs.
const discordCodes = new Set([10003, 10008, 10062, 20028, 20029, 40060, 50001, 50007, 50013, 50035]);
function providerCodes(error: unknown, code: unknown) {
  const fields: { status?: number; code?: number } = {};
  const status = ownField(error, 'status');
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) fields.status = status;
  if (typeof code === 'number' && discordCodes.has(code)) fields.code = code;
  return fields;
}

export function deliveryErrorFields(error: unknown) {
  const fields: { operation?: string; stage?: string; status?: number; code?: number } = {};
  try {
    if (error instanceof InteractionFailure) {
      const operation = ownField(error, 'operation');
      const stage = ownField(error, 'stage');
      if (typeof operation === 'string' && /^trade(?:\.(?:offer|accept|decline|cancel|list|availability|paused))?$/.test(operation)) fields.operation = operation;
      if (stage === 'execute' || stage === 'confirmation' || stage === 'rejection') fields.stage = stage;
      error = ownField(error, 'cause');
    }
  } catch { return fields; }
  return { ...fields, ...providerCodes(error, ownField(error, 'code')) };
}

// Error objects can contain request bodies, webhook URLs or nested causes.
// All runtime log sites pass an explicit, fixed message. Never let Pino use
// an exception's message or its default stack serializer as a diagnostic.
const knownCodes = new Set([
  'GAME_CONTROL_CUTOFF', 'GAME_UNINITIALIZED', 'GAME_MIGRATION_HISTORY',
  'GAME_SEASON_REWARDS', 'GAME_PATH', 'GAME_MISSING',
  'EACCES', 'ECONNREFUSED', 'ECONNRESET', 'ENOENT', 'ENOSPC', 'ETIMEDOUT',
  'SQLITE_BUSY', 'SQLITE_CANTOPEN', 'SQLITE_CONSTRAINT', 'SQLITE_CORRUPT', 'SQLITE_ERROR',
  'SQLITE_FULL', 'SQLITE_IOERR', 'SQLITE_LOCKED', 'SQLITE_NOTADB', 'SQLITE_READONLY',
  'TokenInvalid', 'DisallowedIntents', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);

function runtimeErrorFields(error: unknown) {
  const fields: { type?: string; status?: number; code?: number | string } = {};
  if (!error || typeof error !== 'object') return fields;
  try {
    if (error instanceof TypeError) fields.type = 'TypeError';
    else if (error instanceof SyntaxError) fields.type = 'SyntaxError';
    else if (error instanceof RangeError) fields.type = 'RangeError';
    else if (error instanceof Error) fields.type = 'Error';
    const code = ownField(error, 'code');
    Object.assign(fields, providerCodes(error, code));
    if (typeof code === 'string' && knownCodes.has(code)) fields.code = code;
  } catch { /* A malformed rejection must not break fatal logging. */ }
  return fields;
}

/**
 * Logs to the console AND to `logs/bot.log`, so a failure survives the terminal it happened
 * in. On 2026-09-03 the bot stopped and left no record anywhere of why; this file is half
 * the answer, and the crash handlers in src/index.ts are the other half — without those,
 * an uncaught error terminates the process before the logger ever sees it, and a log file
 * on its own would have captured nothing.
 *
 * multistream with `sync: true` rather than pino.transport, and the reason is narrower than
 * it might look. Both were tried against a deliberate uncaught throw and BOTH captured the
 * fatal line — a worker transport did not lose it, so do not repeat that as the reason. What
 * sync buys is the removal of the dependency: the transport's write survives only because the
 * worker flushes while the process is tearing down, which pino treats as best effort and
 * which no test here would notice breaking. A synchronous destination has already written
 * before `process.exit(1)` is reached. The cost is throughput this bot does not need.
 *
 * Under Vitest there is no second stream at all: `level` is already 'silent', so a file
 * destination would open a real handle per test file to write nothing to it.
 */
const options = { level, serializers: { err: runtimeErrorFields } };
// The registration check loads command builders, including the logger
// through their handlers. Keep that standalone CLI usable on read-only media.
// The release directory may be a symlink, so compare the entry name only.
const checkingCommands = ['check-commands.js', 'check-commands.ts'].includes(basename(process.argv[1] ?? '').toLowerCase());
export const logger = process.env.VITEST || checkingCommands
  ? pino(options)
  : pino(options, multistream([
    { stream: process.stdout },
    { stream: destination({ dest: 'logs/bot.log', sync: true, mkdir: true }) },
  ]));
