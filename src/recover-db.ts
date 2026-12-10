import { prepareDatabase } from './core/db/recovery.js';

const [mode, source, directory, ...extra] = process.argv.slice(2);
if ((mode !== 'backup' && mode !== 'restore') || !source || !directory || extra.length) {
  console.error('Usage: node dist/recover-db.js <backup|restore> <source.db> <new-directory>');
  process.exitCode = 2;
} else {
  try {
    const result = await prepareDatabase(mode, source, directory);
    console.log(`Verified ${mode}: ${result.path} (${result.players} player accounts)`);
  } catch (error) {
    console.error(`Database ${mode} failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exitCode = 1;
  }
}
