import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import type { Database as DatabaseType } from 'better-sqlite3';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { migrationsFolder, releaseHistory } from './release-schema.js';
import * as schema from './schema.js';

export type Db = BetterSQLite3Database<typeof schema> & { $client: DatabaseType };
export { schema, migrationsFolder };

function connect(sqlite: DatabaseType): Db {
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  return drizzle(sqlite, { schema });
}

// Low-level constructor for disposable fixtures and explicitly reserved files.
export function createDb(path: string): Db {
  return connect(new Database(path));
}

export function initializeDb(path: string): void {
  if (!path || path === ':memory:') throw new Error('Initialization requires a persistent database path.');
  if (['-wal', '-shm', '-journal'].some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false }))) {
    throw new Error('SQLite sidecars already exist here. Preserve them and check the database path.');
  }
  // Reserve the filename before SQLite opens it. Never initialize an existing file.
  closeSync(openSync(path, 'wx', 0o600));
  const db = createDb(path);
  try { migrateDb(db); } finally { db.$client.close(); }
}

export function openGameDb(path: string): Db {
  const temporary = path === ':memory:';
  if (!temporary && !lstatSync(path, { throwIfNoEntry: false })) {
    throw new Error('Game database missing. Check DATABASE_PATH, restore the existing park, or use init for a new game.');
  }
  const sqlite = new Database(path, { fileMustExist: !temporary });
  try {
    if (!temporary) {
      releaseHistory(sqlite);
      sqlite.prepare('SELECT u.discord_id, d.species_id, l.kind FROM users u, dinos d, lots l LIMIT 0').get();
    }
    const db = connect(sqlite);
    migrateDb(db);
    return db;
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
}
