import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '../src/core/db/index.js';
import * as renderer from '../src/core/render/client.js';
import { routeInteraction } from '../src/core/router.js';
import { SEASON_DAYS } from '../src/core/world.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { HELP_TOPICS } from '../src/modules/help/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { buildParkSnapshot } from '../src/modules/park/snapshot.js';
import { fakeCommand, makeCtx, testRegistry } from './harness.js';

const user = 'keeper';
const rollover = 691 * SEASON_DAYS * 86_400_000;
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: rollover - 60_000 });
  Object.assign(ctx.config.modules, { help: true, park: true, daily: true, hub: true, care: true, hatchery: true, expeditions: true });
  getOrCreateUser(ctx, user, 'Original name');
  ctx.db.update(schema.users).set({ ratingHighWater: 400 }).run();
});
afterEach(() => {
  vi.restoreAllMocks();
  ctx.db.$client.close();
});

const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
const seasons = () => ctx.db.select().from(schema.seasonProgress).all();

async function open(name: 'help' | 'daily', topic?: string) {
  const cmd = fakeCommand({ name, user, guild: 'g', createdTimestamp: ctx.now(), options: topic ? { topic } : {} });
  await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
  return cmd;
}

it('saves the first season bonus for the next eligible action across rollover', async () => {
  await open('help');
  expect(seasons()).toEqual([]);
  expect(ctx.db.select().from(schema.dailyQuests).all()).toEqual([]);
  ctx.setNow(rollover + 60_000);
  await open('daily');
  expect(seasons()).toMatchObject([{ seasonIndex: 691, headStart: 16 }]);
  expect(ctx.db.select().from(schema.dailyQuests).all().length).toBeGreaterThan(0);
});

it('leaves an existing board, bonus and saved player name alone on every help screen', async () => {
  await open('daily');
  expect(seasons()).toMatchObject([{ seasonIndex: 690, headStart: 16 }]);
  ctx.db.update(schema.users).set({ displayName: 'Original name' }).run();
  ctx.setNow(rollover + 60_000);
  vi.spyOn(renderer, 'renderPark').mockRejectedValue(new Error('offline'));
  const before = changes();
  for (const topic of [undefined, ...Object.keys(HELP_TOPICS)]) {
    const cmd = await open('help', topic);
    expect(cmd.replies).toHaveLength(1);
    expect(cmd.replies[0]).toHaveProperty('embeds');
    expect(changes(), topic ?? 'overview').toBe(before);
  }
  expect(seasons()).toMatchObject([{ seasonIndex: 690, headStart: 16 }]);
  expect(ctx.db.select().from(schema.users).get()?.displayName).toBe('Original name');
});

it('shows current escapes in private Park help without settling them or holding a lock during rendering', async () => {
  const lot = ctx.db.insert(schema.lots).values({
    userId: user, type: 'paddock', kind: 'herbivore_paddock', name: 'Herbivore Paddock',
  }).returning().get();
  const old = ctx.now() - 72 * 3_600_000;
  for (const [lotId, lastFedAt] of [[lot.id, old], [lot.id, ctx.now()], [null, old]] as const) {
    ctx.db.insert(schema.dinos).values({ userId: user, lotId, speciesId: 'triceratops', lastFedAt, hatchedAt: old }).run();
  }
  const lock = vi.fn();
  const render = vi.spyOn(renderer, 'renderPark').mockImplementation(async () => {
    lock(ctx.db.$client.inTransaction);
    throw new Error('offline');
  });
  const before = changes();
  const cmd = await open('help', 'park');
  expect(cmd.deferOpts).toEqual([{ flags: MessageFlags.Ephemeral }]);
  expect(JSON.stringify(cmd.replies[0])).toContain('Herbivore Paddock level 1');
  expect(lock).toHaveBeenCalledWith(false);
  const snapshot = render.mock.calls[0][0];
  expect(snapshot).toMatchObject({ dinoCount: 3, escapedCount: 1 });
  expect(snapshot.lots[0].dinos.map(d => d.escaped).sort()).toEqual([false, true]);
  expect(ctx.db.select().from(schema.dinos).all().every(d => d.escapedAt === null)).toBe(true);
  expect(changes()).toBe(before);
  // A regular owner snapshot still settles escapes and shows the same park.
  expect(buildParkSnapshot(ctx, user)).toEqual(snapshot);
  expect(ctx.db.select().from(schema.dinos).all().filter(d => d.escapedAt !== null)).toHaveLength(1);
});
