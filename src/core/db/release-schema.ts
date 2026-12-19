import Database from 'better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import { SEASON_RUNGS } from '../../data/season-rewards.js';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';

export const migrationsFolder = fileURLToPath(new URL('../../../drizzle', import.meta.url));

// Static diagnostics for operator logs. Keep paths and SQL out of the code.
export class GameStartupError extends Error {
  constructor(readonly code: 'GAME_CONTROL_CUTOFF' | 'GAME_UNINITIALIZED' | 'GAME_MIGRATION_HISTORY'
    | 'GAME_SEASON_REWARDS' | 'GAME_PATH' | 'GAME_MISSING', message: string) {
    super(message);
  }
}

// ASCII DWLD in SQLite's application_id header. Only fresh game files set it.
export const DINO_APPLICATION_ID = 0x44574c44;

export function readControlEpoch(db: Database.Database): number | undefined {
  const marked = db.pragma('application_id', { simple: true }) === DINO_APPLICATION_ID;
  const rows = db.prepare('SELECT id, after_ms FROM game_control_epoch LIMIT 2').all() as
    { id: number; after_ms: number }[];
  if (!marked && !rows.length) return undefined; // Upgrading an existing game.
  const [row] = rows;
  if (!marked || rows.length !== 1 || row.id !== 1 || !Number.isSafeInteger(row.after_ms) || row.after_ms <= 0) {
    throw new GameStartupError('GAME_CONTROL_CUTOFF', 'Missing or invalid Discord control cutoff. Check game initialization.');
  }
  return row.after_ms;
}

export function releaseHistory(db: Database.Database) {
  const known = readMigrationFiles({ migrationsFolder });
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='__drizzle_migrations'").get()) {
    throw new GameStartupError('GAME_UNINITIALIZED', 'Uninitialized game database. Check DATABASE_PATH. Restore existing parks or use init for a new game.');
  }
  const applied = db.prepare('SELECT created_at, hash FROM __drizzle_migrations ORDER BY created_at').all() as Array<{ created_at: number; hash: string }>;
  if (!applied.length || applied.length > known.length) throw new GameStartupError('GAME_MIGRATION_HISTORY', 'Missing or newer migration history.');
  for (const [index, row] of applied.entries()) {
    const migration = known[index];
    // Git checkouts can use either LF or CRLF. Drizzle hashes the bytes it reads.
    const normalized = migration.sql.join('--> statement-breakpoint').replace(/\r\n/g, '\n');
    const digest = (sql: string) => createHash('sha256').update(sql).digest('hex');
    if (row.created_at !== migration.folderMillis ||
        ![migration.hash, digest(normalized), digest(normalized.replace(/\n/g, '\r\n'))].includes(row.hash)) {
      throw new GameStartupError('GAME_MIGRATION_HISTORY', 'Unrecognized migration history. Check the database and application version.');
    }
  }
  return { applied: known.slice(0, applied.length), current: applied.length === known.length };
}

// A restored schedule must apply one valid cutoff to every park.
export function verifyTradeSeasonRelease(db: Database.Database): void {
  const rows = db.prepare('SELECT id, first_season FROM trade_season_release LIMIT 2').all() as
    Array<{ id: number; first_season: number }>;
  const row = rows[0];
  if (!row || rows.length !== 1 || row.id !== 1 || !Number.isSafeInteger(row.first_season) || row.first_season < 1) {
    throw new GameStartupError('GAME_SEASON_REWARDS', 'Missing or invalid trade season schedule.');
  }
}

// The schema and journal can be intact even if a recovered file lost its published prize data.
export function verifySeasonRewardSchedule(db: Database.Database): void {
  // Release 0044 publishes one ladder. An extra row could supersede valid opening terms.
  const rows = db.prepare('SELECT first_season, rungs FROM season_reward_ladders ORDER BY first_season LIMIT 2').all() as
    Array<{ first_season: number; rungs: string }>;
  if (rows.length === 1 && rows[0].first_season === 0) {
    let rungs: unknown;
    try { rungs = JSON.parse(rows[0].rungs); }
    catch { throw new GameStartupError('GAME_SEASON_REWARDS', 'Malformed published season reward schedule.'); }
    if (isDeepStrictEqual(rungs, SEASON_RUNGS)) return;
  }
  throw new GameStartupError('GAME_SEASON_REWARDS', 'Missing or incompatible published season reward schedule.');
}

// Rebuild the reference in memory, never on the source. The journal alone would
// survive a dropped index or a claims table rebuilt without its uniqueness constraint.
export function verifyReleaseSchema(db: Database.Database, history: ReturnType<typeof releaseHistory>): void {
  const reference = new Database(':memory:');
  try {
    reference.pragma('foreign_keys = OFF');
    reference.transaction(() => {
      for (const migration of history.applied) {
        for (const statement of migration.sql) reference.exec(statement);
      }
    })();
    const required = reference.prepare(`SELECT name, type, sql FROM sqlite_schema
      WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'`).all() as Array<{name: string; type: string; sql: string}>;
    const definition = db.prepare('SELECT sql FROM sqlite_schema WHERE type = ? AND name = ?').pluck();
    const normalize = (sql: string) => sql.replace(/\r\n/g, '\n').trim();
    const expectedTriggers = new Set(required.filter(object => object.type === 'trigger').map(object => object.name));
    const triggers = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'").pluck().all();
    if (triggers.some(name => !expectedTriggers.has(String(name)))) throw new Error('Unexpected database trigger.');
    const uniqueIndexes = 'SELECT name FROM pragma_index_list(?) WHERE "unique" = 1';
    const referenceUnique = reference.prepare(uniqueIndexes).pluck();
    const actualUnique = db.prepare(uniqueIndexes).pluck();
    for (const object of required) {
      const actual = definition.get(object.type, object.name);
      if (typeof actual !== 'string' || normalize(actual) !== normalize(object.sql)) {
        throw new Error(`Missing or incompatible game ${object.type}: ${object.name}.`);
      }
      if (object.type === 'table') {
        const expected = new Set(referenceUnique.all(object.name));
        if (actualUnique.all(object.name).some(name => !expected.has(name))) {
          throw new Error(`Unexpected uniqueness constraint on ${object.name}.`);
        }
      }
    }
    if (required.some(object => object.name === 'game_control_epoch')) readControlEpoch(db);
    if (required.some(object => object.name === 'trade_season_release')) verifyTradeSeasonRelease(db);
    if (required.some(object => object.name === 'season_reward_ladders')) verifySeasonRewardSchedule(db);
  } finally { reference.close(); }
}
