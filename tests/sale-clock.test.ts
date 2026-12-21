import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { MessageFlags } from 'discord.js';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { readStat } from '../src/core/stats.js';
import { DAY_MS } from '../src/core/clock.js';
import { adminReset } from '../src/modules/admin/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { seasonPoints } from '../src/modules/daily/season.js';
import { protectPausedHubVisit, questProgress } from '../src/modules/daily/service.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { previewSell, sellDino } from '../src/modules/shop/shards.js';
import { fakeAutocomplete, fakeButton, fakeCommand, makeCtx, replyText, testRegistry } from './harness.js';

const start = 700 * 30 * DAY_MS;
const midnight = start + DAY_MS;

function setup() {
  const rng = vi.fn(() => 0.1);
  const ctx = makeCtx({ nowMs: start, rng });
  Object.assign(ctx.config.modules, { daily: true, shop: true, hub: true });
  getOrCreateUser(ctx, 'p', 'p');
  const copies = ctx.db.insert(schema.dinos).values(Array.from({ length: 3 }, () => ({
    userId: 'p', speciesId: 'triceratops', hatchedAt: start, lastFedAt: start,
  }))).returning().all();
  const open = async (id: number) => {
    const cmd = fakeCommand({ name: 'sell', user: 'p', guild: 'g', options: { dino: id }, createdTimestamp: midnight });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), ctx.config.modules.daily ? dailyRouterHooks : undefined);
    expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    return cmd.replies[0];
  };
  const quote = async (id: number) => {
    const button = JSON.stringify(await open(id)).match(/sell:quoted:[^"]+/)?.[0];
    expect(button).toBeDefined();
    return button!;
  };
  const press = async (customId: string) => {
    const btn = fakeButton({ customId, user: 'p', guild: 'g', ephemeral: true, createdTimestamp: midnight });
    await routeInteraction(ctx, testRegistry, btn.asInteraction(), ctx.config.modules.daily ? dailyRouterHooks : undefined);
    return btn;
  };
  const state = () => ({
    player: ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'p')).get(),
    dinosaurs: ctx.db.select().from(schema.dinos).all(),
    quests: ctx.db.select().from(schema.dailyQuests).all(),
    seasons: ctx.db.select().from(schema.seasonProgress).all(),
    stats: ctx.db.select().from(schema.userStats).all(),
    ledger: ctx.db.select().from(schema.txLog).all(),
  });
  return { ctx, rng, copies, open, quote, press, state };
}

describe('sales behind a saved park date', () => {
  it('waits on quotes, autocomplete and every private confirmation until the saved UTC day', async () => {
    const { ctx, copies, quote, press, open, rng, state } = setup();
    const id = copies[0].id;
    const button = await quote(id);
    ctx.setNow(midnight);
    dailyRouterHooks.preDispatch!(ctx, 'p');
    expect(questProgress(ctx, 'p').find(q => q.def.id === 'sell_2')?.progress).toBe(0);
    ctx.setNow(midnight - 1);
    const before = state();
    const auto = fakeAutocomplete({ name: 'sell', user: 'p', focused: { name: 'dino', value: '' } });
    await routeInteraction(ctx, testRegistry, auto.asInteraction(), dailyRouterHooks);
    expect(auto.replies[0]).toEqual([{ name: expect.stringMatching(/clock/i), value: 0 }]);
    for (const value of [id, 0]) {
      const blocked = await open(value);
      expect(replyText(blocked)).toContain('/sell');
      expect(JSON.stringify(blocked)).not.toContain('sell:quoted');
    }
    for (const key of [button, button, `sell:confirm:${id}`, button.split(':').slice(0, -1).join(':')]) {
      const refused = await press(key);
      expect(refused.replyKinds).toEqual(['update']);
      expect(refused.replies[0]).toMatchObject({ content: expect.stringContaining('/sell'), components: [], embeds: [], attachments: [] });
    }
    expect(state()).toEqual(before);
    expect(rng).not.toHaveBeenCalled();
    ctx.setNow(midnight);
    for (const copy of copies.slice(0, 2)) {
      const fresh = await quote(copy.id);
      expect(replyText((await press(fresh)).replies[0])).toContain('Sold for');
      expect(replyText((await press(fresh)).replies[0])).toContain('do not own');
    }
    const after = state();
    expect(after.dinosaurs).toEqual([copies[2]]);
    expect(after.player!.cash - before.player!.cash).toBe(100);
    expect(after.player!.shards - before.player!.shards).toBe(2);
    expect(readStat(ctx, 'p', 'dinos_sold')).toBe(2);
    expect(seasonPoints(ctx, 'p')).toBe(6);
    expect(questProgress(ctx, 'p').find(q => q.def.id === 'sell_2')?.complete).toBe(true);
  });

  it.each(['sell', 'season'])('rejects the bare %s prefix before any player update', async customId => {
    const { ctx, state } = setup();
    const before = state();
    const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const count = writes();
    const button = fakeButton({ customId, user: 'p', guild: 'g', componentIds: [customId + ':other'] });
    await routeInteraction(ctx, testRegistry, button.asInteraction(), dailyRouterHooks);
    expect(button.deferOpts).toEqual([{ kind: 'update' }]);
    expect(writes()).toBe(count);
    expect(state()).toEqual(before);
  });

  it('still initializes the first park on an ordinary missing-dinosaur error', async () => {
    const ctx = makeCtx({ nowMs: start });
    Object.assign(ctx.config.modules, { daily: true, shop: true });
    const cmd = fakeCommand({ name: 'sell', user: 'new', guild: 'g', options: { dino: 999 }, createdTimestamp: start });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
    expect(replyText(cmd.replies[0])).toContain('do not own');
    expect(ctx.db.select().from(schema.users).get()?.starterPaddock).toBe('awaiting_hatch');
    expect(ctx.db.select().from(schema.foodInventory).all()).not.toHaveLength(0);
    expect(ctx.db.select().from(schema.dailyQuests).all()).not.toHaveLength(0);
    expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
  });

  it.each(['daily_quests', 'season_progress'])('rolls back a first park when %s setup fails', async table => {
    const ctx = makeCtx({ nowMs: start });
    Object.assign(ctx.config.modules, { daily: true, shop: true });
    ctx.db.$client.exec(`CREATE TRIGGER fail_setup BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
    const cmd = fakeCommand({ name: 'sell', user: 'new', guild: 'g', options: { dino: 999 }, createdTimestamp: start });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.foodInventory).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
  });

  it('sends the exact private receipt when Discord loses the update after payment', async () => {
    const { ctx, copies, quote, press, state } = setup();
    const customId = await quote(copies[0].id);
    const btn = fakeButton({ customId, user: 'p', guild: 'g', ephemeral: true, createdTimestamp: start });
    Object.assign(btn.asInteraction(), { update: async () => { throw new Error('lost edit'); } });
    await routeInteraction(ctx, testRegistry, btn.asInteraction(), dailyRouterHooks);
    expect(btn.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(replyText(btn.replies[0])).toContain('Sold for **50** cash and **1** shard');
    expect(replyText((await press(customId)).replies[0])).toContain('do not own');
    expect(state().ledger.filter(row => row.reason === 'sell:triceratops')).toHaveLength(1);
    expect(state().dinosaurs).toHaveLength(2);
  });

  it('credits a valid confirmation on the new day before removing a spare', async () => {
    const { ctx, copies, quote, press } = setup();
    ctx.setNow(midnight - 1);
    const key = await quote(copies[0].id);
    ctx.setNow(midnight);
    expect(replyText((await press(key)).replies[0])).toContain('Sold for');
    expect(questProgress(ctx, 'p').find(q => q.def.id === 'sell_2')?.progress).toBe(1);
    expect(seasonPoints(ctx, 'p')).toBe(3);
  });

  it.each(['quote', 'payment'])('never refreshes a replacement park on a delayed %s reply', async stage => {
    const { ctx, copies, quote, state } = setup();
    const id = copies[0].id;
    const interaction = stage === 'quote'
      ? fakeCommand({ name: 'sell', user: 'p', guild: 'g', options: { dino: id } })
      : fakeButton({ customId: await quote(id), user: 'p', guild: 'g', ephemeral: true });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const send = vi.fn(() => pending);
    Object.assign(interaction.asInteraction(), stage === 'quote' ? { reply: send } : { update: send });
    const sent = routeInteraction(ctx, testRegistry, interaction.asInteraction(), dailyRouterHooks);
    expect(send).toHaveBeenCalledOnce();
    expect(state().dinosaurs).toHaveLength(stage === 'quote' ? 3 : 2);
    adminReset(ctx, 'p');
    const reset = state();
    finish();
    await sent;
    expect(state()).toEqual(reset);
  });

  it.each(['board', 'visit'])('protects a saved %s during a Daily pause, including the last shard', async source => {
    const { ctx, copies, state, rng, quote, press, open } = setup();
    ctx.db.update(schema.users).set({ shardsWindowStart: midnight - 3_600_000, shardsWindowEarned: 59 }).run();
    ctx.setNow(midnight);
    if (source === 'board') dailyRouterHooks.preDispatch!(ctx, 'p');
    ctx.config.modules.daily = false;
    if (source === 'visit') protectPausedHubVisit(ctx, 'p', midnight);
    ctx.setNow(midnight - 1);
    const before = state();
    expect(replyText(await open(copies[0].id))).toContain('clock');
    expect(() => previewSell(ctx, 'p', copies[0].id)).toThrow(/clock/);
    expect(() => sellDino(ctx, 'p', copies[0].id)).toThrow(/clock/);
    expect(state()).toEqual(before);
    expect(rng).not.toHaveBeenCalled();
    getOrCreateUser(ctx, 'peer', 'Peer');
    const peer = ctx.db.insert(schema.dinos).values({ userId: 'peer', speciesId: 'triceratops',
      hatchedAt: start, lastFedAt: start }).returning().get();
    expect(sellDino(ctx, 'peer', peer.id).shards).toBe(1);
    ctx.setNow(midnight);
    const fresh = await quote(copies[0].id);
    expect(replyText((await press(fresh)).replies[0])).toContain('**1** shard');
    // The retained board offsets lifetime sales during a pause without drawing new quests.
    expect(state().quests.map(row => row.id)).toEqual(before.quests.map(row => row.id));
    expect(readStat(ctx, 'p', 'dinos_sold')).toBe(1);
    if (source === 'board') {
      ctx.config.modules.daily = true;
      expect(questProgress(ctx, 'p').find(q => q.def.id === 'sell_2')?.progress).toBe(0);
    }
    expect(state().player!.shardsWindowEarned).toBe(60);
    expect(seasonPoints(ctx, 'p')).toBe(0);
  });
});
