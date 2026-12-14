// `multistream` and `destination` are named exports, NOT properties of the `pino` function:
// in pino's types they live inside `declare namespace pino`, so `pino.multistream(...)` fails
// to typecheck (TS2339) even though it resolves at runtime.
import { pino, multistream, destination } from 'pino';

// Silent under Vitest so intentional error-path tests keep pristine output; 'info' in production.
const level = process.env.LOG_LEVEL ?? (process.env.VITEST ? 'silent' : 'info');

export class InteractionFailure extends Error {
  constructor(readonly operation: string, readonly stage: 'execute' | 'confirmation' | 'rejection', cause: unknown) {
    super('Interaction failed', { cause });
  }
}

// Discord request errors can carry private messages, attachments and webhook URLs.
export function deliveryErrorFields(error: unknown) {
  const fields: { operation?: string; stage?: string; status?: number; code?: number } = {};
  if (error instanceof InteractionFailure) {
    fields.operation = error.operation;
    fields.stage = error.stage;
    error = error.cause;
  }
  if (!error || typeof error !== 'object') return fields;
  if ('status' in error && typeof error.status === 'number' && Number.isSafeInteger(error.status)) fields.status = error.status;
  if ('code' in error && typeof error.code === 'number' && Number.isSafeInteger(error.code)) fields.code = error.code;
  return fields;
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
    const status = Object.getOwnPropertyDescriptor(error, 'status')?.value;
    const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
    if (Number.isSafeInteger(status)) fields.status = status;
    if (Number.isSafeInteger(code) || knownCodes.has(code)) fields.code = code;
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
export const logger = process.env.VITEST
  ? pino(options)
  : pino(options, multistream([
    { stream: process.stdout },
    { stream: destination({ dest: 'logs/bot.log', sync: true, mkdir: true }) },
  ]));
