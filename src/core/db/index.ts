import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import type { Database as DatabaseType } from 'better-sqlite3';
import { resolve } from 'node:path';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { GameStartupError, DINO_APPLICATION_ID, readControlEpoch, migrationsFolder, releaseHistory, verifySeasonRewardSchedule, verifyTradeSeasonRelease } from './release-schema.js';
import * as schema from './schema.js';
import { preserveLegacyIncome } from './income-cutover.js';

export type Db = BetterSQLite3Database<typeof schema> & { $client: DatabaseType; readonly controlsAfterMs?: number };
export { schema, migrationsFolder };

export function isSqliteBusy(cause: unknown): boolean {
  const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
  return typeof code === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code);
}

function connect(sqlite: DatabaseType): Db {
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  return drizzle(sqlite, { schema });
}

// Low-level constructor for disposable fixtures and explicitly reserved files.
export function createDb(path: string): Db {
  return connect(new Database(path));
}

export function databaseFile(path: string): string {
  // better-sqlite3 trims filenames and interprets URI names. Filesystem reservation
  // and the driver must address exactly the same ordinary file.
  if (!path || path.trim() !== path || path === ':memory:' || /^file:/i.test(path)) {
    throw new GameStartupError('GAME_PATH', 'Use a filesystem path with no surrounding whitespace for a persistent game database.');
  }
  const resolved = resolve(path);
  if (resolved.trimEnd() !== resolved) throw new GameStartupError('GAME_PATH', 'The resolved database filename ends in whitespace.');
  return resolved;
}

export function initializeDb(input: string): void {
  const path = databaseFile(input);
  if (['-wal', '-shm', '-journal'].some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false }))) {
    throw new Error('SQLite sidecars already exist here. Preserve them and check the database path.');
  }
  // Reserve the filename before SQLite opens it. Never initialize an existing file.
  closeSync(openSync(path, 'wx', 0o600));
  const db = connect(new Database(path, { fileMustExist: true }));
  try { initializeGame(db); } finally { db.$client.close(); }
}

// Mark the reserved file before migration. If init stops before the cutoff
// commits, the next startup must refuse it instead of treating it as legacy.
function initializeGame(db: Db): void {
  db.$client.pragma(`application_id = ${DINO_APPLICATION_ID}`);
  migrateDb(db);
  db.insert(schema.gameControlEpoch).values({ id: 1, afterMs: Date.now() }).run();
}

export function openGameDb(input: string): Db {
  const temporary = input === ':memory:';
  const path = temporary ? input : databaseFile(input);
  if (!temporary && !lstatSync(path, { throwIfNoEntry: false })) {
    throw new GameStartupError('GAME_MISSING', 'Game database missing. Check DATABASE_PATH, restore the existing park, or use init for a new game.');
  }
  const sqlite = new Database(path, { fileMustExist: !temporary });
  try {
    if (!temporary) {
      releaseHistory(sqlite);
      sqlite.prepare('SELECT u.discord_id, d.species_id, l.kind FROM users u, dinos d, lots l LIMIT 0').get();
    }
    const db = connect(sqlite);
    if (temporary) initializeGame(db);
    else migrateDb(db);
    verifySeasonRewardSchedule(sqlite);
    verifyTradeSeasonRelease(sqlite);
    // Immutable for this file. Read once per connection, never per Discord click.
    return Object.assign(db, { controlsAfterMs: readControlEpoch(sqlite) });
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

export function migrateDb(db: Db): void {
  // drizzle runs each migration inside a transaction, and `PRAGMA foreign_keys`
  // is a no-op mid-transaction — so a table-recreate migration's own OFF/ON
  // pragmas never take effect and `DROP TABLE` fails against child rows on a
  // populated DB. Toggle enforcement here, outside the transaction, then restore
  // it (the runtime relies on foreign_keys = ON, set in createDb).
  db.$client.pragma('foreign_keys = OFF');
  try {
    migrate(db, { migrationsFolder });
  } finally {
    db.$client.pragma('foreign_keys = ON');
  }
  preserveLegacyIncome(db);
}
