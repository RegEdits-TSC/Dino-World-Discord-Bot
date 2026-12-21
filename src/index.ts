import 'dotenv/config';
import { Client, GatewayIntentBits, Events } from 'discord.js';
import { loadConfig } from './core/config.js';
import { openGameDb } from './core/db/index.js';
import { EconomyService } from './core/economy.js';
import { loadAppEmojis } from './core/emojis.js';
import { logger } from './core/logger.js';
import { ModuleRegistry } from './core/modules.js';
import { clientSender, deliverNotification, registerActivityReminders } from './core/notify.js';
import { routeInteraction } from './core/router.js';
import { pruneDuelDeclines, prunePracticeCooldowns } from './modules/duels/service.js';
import { pruneHatchReceipts } from './core/hatch-receipts.js';
import { pruneOwnerHistory } from './modules/admin/history.js';
import { pruneActivityHistory } from './core/activity-history.js';
import { Scheduler } from './core/scheduler.js';
import { ALL_MODULES } from './core/module-list.js';
import { dailyRouterHooks } from './modules/daily/hooks.js';
import { initialReminderSetup } from './initial-reminders.js';
import { registerWorldBroadcast } from './modules/world/broadcast.js';
import { registerCareSweep } from './modules/park/alert-sweep.js';
import type { Ctx } from './core/context.js';

// Registered before any other statement so a failure DURING startup is caught too — a throw
// out of loadConfig or migrateDb is exactly the kind that used to vanish. Without these the
// process terminates with nothing written through the logger at all: on 2026-09-03 the bot
// stopped and left no record anywhere of why, which is the incident this pair exists for.
//
// `logger.fatal` then `process.exit(1)` is safe to write synchronously because the logger's
// destinations are both sync (see src/core/logger.ts) — a worker-thread transport could lose
// this exact line to the exit, which is why it does not use one.
//
// Exit rather than continue: an uncaught throw leaves the process in an unknown state, and a
// bot that keeps serving interactions from one is worse than a bot that is visibly down.
let phase = 'configuration';
process.on('uncaughtException', (err) => {
  logger.fatal({ phase, err }, 'uncaught exception — exiting');
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  // `reason` is `unknown` and frequently not an Error, so it is logged under `err` for pino's
  // serialiser without being asserted to be one.
  logger.fatal({ phase, err: reason }, 'unhandled rejection — exiting');
  process.exit(1);
});

const config = loadConfig();
phase = 'database';
const db = openGameDb(config.databasePath);
phase = 'setup';
const scheduler = new Scheduler(db);
const ctx: Ctx = {
  db, economy: new EconomyService(db), config, scheduler,
  now: () => Date.now(), rng: Math.random,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  notify: (userId, originGuildId, message, maySend) => deliverNotification(sender, ctx, userId, originGuildId, message, maySend),
};
const registry = new ModuleRegistry(ALL_MODULES, config.modules);
// Some public cards include player-supplied names. Keep mention parsing off
// for every send, including private editing confirmations.
const client = new Client({ intents: [GatewayIntentBits.Guilds], allowedMentions: { parse: [] } });

const sender = clientSender(client);
registerActivityReminders(sender, ctx);
registerWorldBroadcast(ctx, sender);
registerCareSweep(ctx, sender);

// Activity history expires even when care sweeps are disabled or no player logs in.
function expireSupportHistory(): void {
  try { pruneDuelDeclines(ctx); }
  catch { logger.error('Duel decline cleanup failed'); }
  try { prunePracticeCooldowns(ctx); }
  catch { logger.error('Practice cooldown cleanup failed'); }
  try { pruneHatchReceipts(ctx); }
  catch { logger.error('Hatch receipt cleanup failed'); }
  try { pruneOwnerHistory(ctx); }
  catch { logger.error('Owner history cleanup failed'); }
  try { pruneActivityHistory(ctx); }
  catch { logger.error('Activity reminder history cleanup failed'); }
}
expireSupportHistory();
setInterval(expireSupportHistory, 15 * 60_000);

let armMissingTimers: (() => void) | undefined;
setInterval(() => {
  armMissingTimers?.();
  scheduler.tick(Date.now()).catch((e) => logger.error({ err: e }, 'scheduler tick failed'));
}, 30_000);

client.on(Events.InteractionCreate, (i) => {
  routeInteraction(ctx, registry, i, config.modules.daily ? dailyRouterHooks : undefined).catch((e) => logger.error({ err: e }, 'route failed'));
});
client.on('error', (e) => logger.error({ err: e }, 'discord client error'));
client.once(Events.ClientReady, (c) => {
  phase = 'running';
  logger.info(`Logged in as ${c.user.tag}`);
  void loadAppEmojis(client);
  armMissingTimers = initialReminderSetup(ctx);
  armMissingTimers();
  scheduler.tick(Date.now()).catch((e) => logger.error({ err: e }, 'scheduler boot scan failed'));
});
phase = 'discord login';
await client.login(config.token);
