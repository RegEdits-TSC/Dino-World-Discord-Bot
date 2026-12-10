import Database from 'better-sqlite3';
import { chmodSync, mkdirSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDb, databaseFile, migrateDb } from './index.js';
import { releaseHistory, verifyReleaseSchema } from './release-schema.js';

type Sqlite = Database.Database;

function checkIntegrity(db: Sqlite): void {
  if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('SQLite integrity check failed.');
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('A foreign key points to a missing row.');
  if (db.prepare(`SELECT 1 FROM dinos d JOIN lots l ON l.id = d.lot_id
    WHERE l.user_id <> d.user_id LIMIT 1`).get()) throw new Error('A housed dinosaur and its lot have different owners.');
}

export async function prepareDatabase(mode: 'backup' | 'restore', source: string, newDirectory: string) {
  const directory = resolve(newDirectory);
  const staged = join(directory, 'incomplete.db');
  const published = join(directory, 'park.db');
  const original = new Database(databaseFile(source), { readonly: true, fileMustExist: true });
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
    const history = releaseHistory(copy.$client);
    verifyReleaseSchema(copy.$client, history);
    checkIntegrity(copy.$client);
    if (mode === 'restore' && !history.current) {
      migrateDb(copy);
      checkIntegrity(copy.$client);
      const migrated = releaseHistory(copy.$client);
      if (!migrated.current) throw new Error('Incomplete migration.');
      verifyReleaseSchema(copy.$client, migrated);
    }
    players = copy.$client.prepare('SELECT COUNT(*) FROM users').pluck().get() as number;
    // Fold any writes from migration into a standalone file before it becomes visible.
    if (copy.$client.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') throw new Error('Could not finalize snapshot.');
  } finally {
    copy.$client.close();
  }
  renameSync(staged, published);
  return { path: published, players };
}
