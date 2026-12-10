import { initializeDb } from './core/db/index.js';
import { prepareDatabase } from './core/db/recovery.js';

const [mode, source, directory, ...extra] = process.argv.slice(2);
try {
  if (mode === 'init' && source && directory === undefined) {
    initializeDb(source);
    console.log('Initialized a new Dino World database.');
  } else if ((mode === 'backup' || mode === 'restore') && source && directory && !extra.length) {
    const result = await prepareDatabase(mode, source, directory);
    console.log(`Verified ${mode}: ${result.path} (${result.players} player accounts)`);
  } else {
    console.error('Usage: node dist/recover-db.js init <new-file.db> | <backup|restore> <source.db> <new-directory>');
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`Database operation failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
}
