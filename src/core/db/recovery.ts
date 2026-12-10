import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { createDb, migrateDb, migrationsFolder, schema } from './index.js';

type Sqlite = Database.Database;

function checkIntegrity(db: Sqlite): void {
  if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('SQLite integrity check failed.');
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('A foreign key points to a missing row.');
  if (db.prepare(`SELECT 1 FROM dinos d JOIN lots l ON l.id = d.lot_id
    WHERE l.user_id <> d.user_id LIMIT 1`).get()) throw new Error('A housed dinosaur and its lot have different owners.');
}

// Drizzle orders migrations by journal timestamp. The same committed SQL can have LF
// or CRLF bytes on our supported hosts, both of which Drizzle hashes as read.
function checkHistory(db: Sqlite): boolean {
  const known = readMigrationFiles({ migrationsFolder });
  const applied = db.prepare('SELECT created_at, hash FROM __drizzle_migrations ORDER BY created_at').all() as Array<{ created_at: number; hash: string }>;
  if (!applied.length || applied.length > known.length) throw new Error('Missing or newer migration history.');
  for (const [index, row] of applied.entries()) {
    const migration = known[index];
    const normalized = migration.sql.join('--> statement-breakpoint').replace(/\r\n/g, '\n');
    const hash = (sql: string) => createHash('sha256').update(sql).digest('hex');
    if (row.created_at !== migration.folderMillis ||
        ![migration.hash, hash(normalized), hash(normalized.replace(/\n/g, '\r\n'))].includes(row.hash)) {
      throw new Error('Unrecognized migration history. Check the database and application version.');
    }
  }
  return applied.length === known.length;
}

function checkCurrentSchema(db: ReturnType<typeof createDb>): void {
  const columns = db.$client.prepare('SELECT name FROM pragma_table_info(?)').pluck();
  for (const table of Object.values(schema)) {
    const name = getTableName(table);
    const present = new Set(columns.all(name));
    if (Object.values(getTableColumns(table)).some(column => !present.has(column.name))) {
      throw new Error(`Missing or incompatible game table: ${name}.`);
    }
  }
}

export async function prepareDatabase(mode: 'backup' | 'restore', source: string, newDirectory: string) {
  const directory = resolve(newDirectory);
  const staged = join(directory, 'incomplete.db');
  const published = join(directory, 'park.db');
  const original = new Database(source, { readonly: true, fileMustExist: true });
  try {
    // Exclusive directory creation reserves the namespace, including SQLite sidecars.
    mkdirSync(directory, { mode: 0o700 });
    await original.backup(staged);
  } finally {
    original.close();
  }

  const copy = createDb(staged);
  let players: number;
  try {
    chmodSync(staged, 0o600);
    const current = checkHistory(copy.$client);
    checkIntegrity(copy.$client);
    if (!current) {
      if (mode === 'backup') throw new Error('Use the source release to back up this older database, or restore it into a new directory.');
      migrateDb(copy);
      checkIntegrity(copy.$client);
      if (!checkHistory(copy.$client)) throw new Error('Incomplete migration.');
    }
    checkCurrentSchema(copy);
    players = copy.$client.prepare('SELECT COUNT(*) FROM users').pluck().get() as number;
    // Fold any writes from migration into a standalone file before it becomes visible.
    if (copy.$client.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') throw new Error('Could not finalize snapshot.');
  } finally {
    copy.$client.close();
  }
  renameSync(staged, published);
  return { path: published, players };
}
