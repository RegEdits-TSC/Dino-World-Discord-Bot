import { REST } from 'discord.js';
import { compareCommands, readRegistrations } from './core/command-check.js';
import { loadModules } from './core/config.js';
import { ModuleRegistry } from './core/modules.js';

async function readExport() {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) throw new Error('Export too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
}

async function check() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !['--stdin', '--live'].includes(args[0])) {
    console.error('Choose --stdin for a JSON command array or --live for a read-only Discord check.');
    return 2;
  }
  const { ALL_MODULES } = await import('./core/module-list.js');
  const registry = new ModuleRegistry(ALL_MODULES, loadModules());
  const expected = registry.commands().map(c => c.data.toJSON());
  let scope = 'Offline';
  let actual: unknown, global: unknown;
  if (args[0] === '--stdin') {
    actual = await readExport();
  } else {
    const dotenv = await import('dotenv');
    dotenv.config({ quiet: true });
    const { DISCORD_TOKEN: token, DISCORD_CLIENT_ID: app, DEV_GUILD_ID: guild } = process.env;
    if (!token || !app) throw new Error('Missing credentials');
    scope = guild ? 'Development guild' : 'Global';
    ({ actual, global } = await readRegistrations(new REST().setToken(token), app, guild || undefined));
  }
  const differences = compareCommands(expected, actual, global);
  if (differences.length) {
    console.error(scope + ' command mismatch\n' + differences.join('\n'));
    return 1;
  }
  console.log(scope + ' command definitions match (' + expected.length + ').');
  return 0;
}

try {
  process.exitCode = await check();
} catch {
  // Provider errors may contain credentials, raw bodies or request paths.
  console.error('Command comparison failed. Check the selected input, configuration and access. No registrations changed.');
  process.exitCode = 2;
}
