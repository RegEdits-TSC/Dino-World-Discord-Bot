// Run after npm run build. Exercise the deployed entry point from outside the checkout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const cli = fileURLToPath(new URL('../dist/recover-db.js', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'dw-recovery-cli-'));
const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: directory });
try {
  run('init', 'source.db');
  const writer = new Database(join(directory, 'source.db'), { fileMustExist: true });
  try {
    writer.pragma('journal_mode = WAL');
    writer.prepare('INSERT INTO users(discord_id, cash, last_collect_at_ms, created_at_ms) VALUES (?, ?, 0, 0)')
      .run('fixture', 777);
    run('backup', 'source.db', 'snapshot');
    writer.prepare('UPDATE users SET cash = ? WHERE discord_id = ?').run(888, 'fixture');
    run('restore', join('snapshot', 'park.db'), 'candidate');
    const restored = new Database(join(directory, 'candidate', 'park.db'), { readonly: true });
    try {
      const cash = 'SELECT cash FROM users WHERE discord_id = ?';
      assert.equal(restored.prepare(cash).pluck().get('fixture'), 777);
      assert.equal(writer.prepare(cash).pluck().get('fixture'), 888);
    } finally { restored.close(); }
  } finally { writer.close(); }
  console.log('Compiled recovery CLI preserved the committed WAL snapshot.');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
