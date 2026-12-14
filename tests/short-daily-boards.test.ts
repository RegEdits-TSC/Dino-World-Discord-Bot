import { QUESTS } from '../src/data/quests.js';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { DAY_MS, escapeAt } from '../src/core/clock.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDb, schema } from '../src/core/db/index.js';
import { track } from '../src/core/stats.js';
import { collectIncome } from '../src/modules/park/income.js';
import { ENERGY_REGEN_MS } from '../src/data/battle/constants.js';
import { feedAll, feedCostFor } from '../src/modules/care/service.js';
import { dailyQuestPool } from '../src/modules/daily/quest-pool.js';
import { dailyModule } from '../src/modules/daily/index.js';
import { rollDailyQuests, questProgress, claimQuests } from '../src/modules/daily/service.js';
import { getOrCreateUser, toClockDinos } from '../src/modules/park/service.js';
import { fakeCommand, makeCtx } from './harness.js';

const daily = dailyModule.commands.find(c => c.data.name === 'daily')!;
const owner = 'park';
function park() {
  const ctx = makeCtx({ nowMs: DAY_MS + 1000 });
  getOrCreateUser(ctx, owner, owner);
  ctx.config.modules.daily = true;
  return ctx;
}
async function open(ctx: ReturnType<typeof park>) {
  const i = fakeCommand({ name: 'daily', user: owner });
  await daily.execute(ctx, i.asChatInput());
  return JSON.parse(JSON.stringify(i.replies[0]));
}
function heldEgg(ctx: ReturnType<typeof park>) {
  ctx.db.insert(schema.eggs).values({ userId: owner, rarity: 'common', source: 'shop', obtainedAt: 0 }).run();
}
describe('short daily boards', () => {
  function housed(ctx: ReturnType<typeof park>) {
    const lot = ctx.db.insert(schema.lots).values({ userId: owner, type: 'paddock', kind: 'herbivore_paddock', name: 'Pen' }).returning().get();
    ctx.db.insert(schema.dinos).values({ userId: owner, lotId: lot.id, speciesId: 'triceratops',
      hunger: 50, lastFedAt: ctx.now(), hatchedAt: 0 }).run();
  }
  function candidates(ctx: ReturnType<typeof park>) {
    return dailyQuestPool(ctx, ctx.db.select().from(schema.users).get()!, 500).map(q => q.id);
  }

  it('budgets each meal from the shared pantry and excludes an overdue escape', () => {
    const ctx = park();
    try {
      ctx.config.modules.care = true;
      housed(ctx);
      const cost = feedCostFor('common', [], ctx.now());
      ctx.db.delete(schema.foodInventory).run();
      ctx.economy.apply(owner, { foods: { ferns: cost } }, 'fixture', ctx.now());
      expect(candidates(ctx)).toEqual([]);
      ctx.economy.apply(owner, { foods: { ferns: 2 * cost } }, 'fixture', ctx.now());
      expect(candidates(ctx)).toEqual(['feed_3']);
      ctx.economy.apply(owner, { foods: { ferns: 5 * cost } }, 'fixture', ctx.now());
      expect(candidates(ctx)).toEqual(['feed_3', 'feed_8']);
      ctx.setNow(20 * DAY_MS);
      expect(candidates(ctx)).toEqual([]);
    } finally { ctx.db.$client.close(); }
  });

  it('only counts a third regular meal if the 95% crossing occurs before midnight', () => {
    const ctx = park();
    try {
      ctx.config.modules.care = true;
      housed(ctx);
      ctx.economy.apply(owner, { foods: { ferns: 500 } }, 'fixture', ctx.now());
      const twoIntervals = 2 * 2.4 * 3_600_000;
      ctx.setNow(DAY_MS * 2 - twoIntervals - 1);
      ctx.db.update(schema.dinos).set({ lastFedAt: ctx.now() }).run();
      expect(candidates(ctx)).toContain('feed_3');
      ctx.setNow(ctx.now() + 1);
      expect(candidates(ctx)).not.toContain('feed_3');
    } finally { ctx.db.$client.close(); }
  });

  it('can reserve cash for another diet by feeding already-owned premium food', () => {
    const ctx = park();
    try {
      ctx.setNow(DAY_MS - 1);
      Object.assign(ctx.config.modules, { care: true, shop: true });
      ctx.db.delete(schema.foodInventory).run();
      ctx.economy.apply(owner, { foods: { fruit_basket: 10 } }, 'fixture', ctx.now());
      ctx.db.update(schema.users).set({ cash: 60 }).run();
      for (const speciesId of ['triceratops', 'triceratops', 'compsognathus']) {
        ctx.db.insert(schema.dinos).values({ userId: owner, speciesId, hunger: 50, lastFedAt: ctx.now(), hatchedAt: 0 }).run();
      }
      expect(candidates(ctx)).toContain('feed_3');
    } finally { ctx.db.$client.close(); }
  });

  it('counts two paying collections through the park service and excludes energy regenerating at reset', () => {
    const ctx = park();
    try {
      ctx.setNow(DAY_MS);
      housed(ctx);
      Object.assign(ctx.config.modules, { park: true, battles: true });
      ctx.db.update(schema.users).set({ lastCollectAt: ctx.now() }).run();
      expect(candidates(ctx)).toContain('collect_twice');
      ctx.setNow(DAY_MS + 3_600_000);
      expect(collectIncome(ctx, owner).amount).toBeGreaterThan(0);
      ctx.setNow(DAY_MS + 7_200_000);
      expect(collectIncome(ctx, owner).amount).toBeGreaterThan(0);
      ctx.db.insert(schema.battleProgress).values({ userId: owner, stageId: 'coastal_dig_1' }).run();
      ctx.setNow(2 * DAY_MS - 10);
      housed(ctx); // A live squad member when the final regeneration tick is evaluated.
      ctx.db.update(schema.users).set({ energy: 0, energyUpdatedAt: 2 * DAY_MS - ENERGY_REGEN_MS }).run();
      expect(candidates(ctx)).not.toContain('win_1');
      ctx.db.update(schema.users).set({ energyUpdatedAt: 2 * DAY_MS - ENERGY_REGEN_MS - 1 }).run();
      expect(candidates(ctx)).toContain('win_1');
    } finally { ctx.db.$client.close(); }
  });

  it('requires battle energy while an unescaped squad member is available', () => {
    const ctx = park();
    try {
      housed(ctx);
      ctx.config.modules.battles = true;
      ctx.db.update(schema.dinos).set({ hunger: 1 }).run();
      const deadline = escapeAt(toClockDinos(ctx, owner).clockDinos[0])!;
      ctx.setNow(deadline - 1);
      ctx.db.insert(schema.battleProgress).values({ userId: owner, stageId: 'coastal_dig_1' }).run();
      ctx.db.update(schema.users).set({ energy: 0, energyUpdatedAt: deadline - ENERGY_REGEN_MS }).run();
      expect(candidates(ctx)).not.toContain('win_1');
      ctx.db.update(schema.users).set({ energyUpdatedAt: deadline - ENERGY_REGEN_MS - 1 }).run();
      expect(candidates(ctx)).toContain('win_1');
    } finally { ctx.db.$client.close(); }
  });

  it('distinguishes one banked payout from two collections and checks battle energy before reset', () => {
    const ctx = park();
    try {
      ctx.setNow(2 * DAY_MS - 1);
      housed(ctx);
      Object.assign(ctx.config.modules, { battles: true, park: true });
      ctx.db.update(schema.users).set({ energy: 0, energyUpdatedAt: ctx.now(), lastCollectAt: ctx.now() }).run();
      ctx.db.insert(schema.battleProgress).values({ userId: owner, stageId: 'coastal_dig_1' }).run();
      expect(candidates(ctx)).toEqual([]);
      ctx.db.update(schema.users).set({ pendingParkCash: 500, energy: 1 }).run();
      expect(candidates(ctx)).toEqual(['collect_cash', 'win_1']);
      ctx.db.update(schema.users).set({ energy: 5 }).run();
      expect(candidates(ctx)).toEqual(['collect_cash', 'fight_5', 'win_1', 'win_3']);
    } finally { ctx.db.$client.close(); }
  });
  it('keeps zero, one and two issued tasks fixed across later unlocks, then draws again the next day', async () => {
    const ctx = park();
    try {
      const ids = () => questProgress(ctx, owner).map(q => q.row.id);
      const card = await open(ctx);
      expect(card.components).toEqual([]);
      expect(ids()).toEqual([]);
      ctx.config.modules.expeditions = true;
      await open(ctx);
      expect(ids()).toEqual([]);
      ctx.setNow(2 * DAY_MS + 1000);
      await open(ctx);
      expect(ids()).toHaveLength(1);
      const one = ids();
      ctx.config.modules.hatchery = true;
      await open(ctx);
      expect(ids()).toEqual(one);
      ctx.setNow(3 * DAY_MS + 1000);
      ctx.config.modules.expeditions = false;
      heldEgg(ctx); heldEgg(ctx);
      await open(ctx);
      const two = ids();
      expect(two).toHaveLength(2);
      ctx.config.modules.expeditions = true;
      await open(ctx);
      expect(ids()).toEqual(two);
      ctx.setNow(4 * DAY_MS + 1000);
      await open(ctx);
      expect(ids()).toHaveLength(3);
    } finally { ctx.db.$client.close(); }
  });

  it.each([0, 1])('a dig returning at reset needs a full millisecond of margin (%i ms)', async margin => {
    const ctx = park();
    try {
      ctx.config.modules.expeditions = true;
      ctx.config.modules.hatchery = true;
      ctx.setNow(DAY_MS - 60_000);
      ctx.db.insert(schema.expeditions).values({
        userId: owner, siteId: 'coastal_dig', departedAt: 1, returnsAt: DAY_MS - margin,
      }).run();
      await open(ctx);
      expect(questProgress(ctx, owner).map(q => q.row.questId)).toEqual(margin ? ['expedition_1'] : []);
    } finally { ctx.db.$client.close(); }
  });

  it('checks occupied incubators and never credits hatches at midnight to today', async () => {
    const ctx = park();
    try {
      ctx.config.modules.hatchery = true;
      for (let n = 0; n < 4; n++) heldEgg(ctx);
      const egg = ctx.db.select().from(schema.eggs).get()!;
      ctx.db.update(schema.eggs).set({ incubationStartedAt: 1, hatchesAt: DAY_MS }).where(eq(schema.eggs.id, egg.id)).run();
      ctx.setNow(DAY_MS - 60_000);
      await open(ctx);
      expect(questProgress(ctx, owner)).toEqual([]);
      ctx.setNow(DAY_MS);
      await open(ctx);
      expect(questProgress(ctx, owner).map(q => q.def.requirement)).toEqual(['hatchery', 'hatchery']);
    } finally { ctx.db.$client.close(); }
  });

  it.each([true, false])('only personally opened empty days bridge a six-day streak (second day opened: %s)', async secondOpen => {
    const ctx = park();
    try {
      ctx.db.update(schema.users).set({ lastQuestClaimAt: 1000, questStreak: 6, questStreakBest: 6, questChestDays: 6 }).run();
      const first = await open(ctx);
      expect(first.embeds[0].description).toContain('streak is protected');
      await open(ctx);
      ctx.setNow(2 * DAY_MS + 1000);
      rollDailyQuests(ctx, owner);
      if (secondOpen) await open(ctx);
      const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, owner)).get()!;
      expect(user).toMatchObject({ questStreak: 6, questStreakBest: 6, lastQuestClaimAt: 1000 });
      expect(claimQuests(ctx, owner).claimed).toEqual([]);
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
      ctx.setNow(3 * DAY_MS + 1000);
      ctx.config.modules.expeditions = true;
      await open(ctx);
      track(ctx, owner, 'expeditions_claimed', 2);
      const paid = claimQuests(ctx, owner);
      expect(paid.streak).toBe(secondOpen ? 7 : 1);
      expect(paid.chest?.claimDays).toBe(7);
      expect(claimQuests(ctx, owner).claimed).toEqual([]);
    } finally { ctx.db.$client.close(); }
  });

  it('locks before reading a milestone claim across separate database connections', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dino-quest-claim-'));
    const path = join(dir, 'game.db');
    const first = makeCtx({ db: createDb(path), nowMs: 2 * DAY_MS });
    const second = makeCtx({ db: createDb(path), nowMs: first.now() });
    try {
      second.db.$client.pragma('busy_timeout = 0');
      const before = getOrCreateUser(first, owner, owner);
      first.db.update(schema.users).set({ lastQuestClaimAt: DAY_MS, questStreak: 6, questStreakBest: 6, questChestDays: 6 }).run();
      first.db.insert(schema.dailyQuests).values({ userId: owner, dayKey: '1970-01-03', slot: 0,
        questId: 'feed_3', issuedDefinition: QUESTS.find(q => q.id === 'feed_3')!, baseline: 0, target: 3 }).run();
      track(first, owner, 'dinos_fed', 3);
      const claim = claimQuests({ ...first, now: () => {
        expect(() => claimQuests(second, owner)).toThrow(/database is locked/i);
        return first.now();
      } }, owner);
      expect(claim.chest?.claimDays).toBe(7);
      expect(claimQuests(second, owner).claimed).toEqual([]);
      expect(first.db.select().from(schema.users).get()?.cash).toBe(before.cash + claim.rewards.cash + claim.chest!.cash);
      expect(first.db.select().from(schema.users).get()?.questStreak).toBe(7);
    } finally {
      second.db.$client.close();
      first.db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts a future housed bulk feed when the full roster becomes hungry', () => {
    const ctx = park();
    try {
      ctx.config.modules.park = true;
      for (let i = 0; i < 3; i++) housed(ctx);
      ctx.db.update(schema.dinos).set({ hunger: 100 }).run();
      ctx.economy.apply(owner, { foods: { ferns: 30 } }, 'fixture', ctx.now());
      expect(candidates(ctx)).toContain('feed_3');
      ctx.setNow(ctx.now() + 2.4 * 3_600_000);
      expect(feedAll(ctx, owner).fed).toHaveLength(3);
    } finally { ctx.db.$client.close(); }
  });

  it('cannot revive a streak that lapsed before the first empty board', async () => {
    const ctx = park();
    try {
      ctx.db.update(schema.users).set({ lastQuestClaimAt: 1000, questStreak: 6, questStreakBest: 6, questChestDays: 6 }).run();
      ctx.setNow(2 * DAY_MS + 1000);
      expect((await open(ctx)).embeds[0].description).not.toContain('protected');
      ctx.setNow(3 * DAY_MS + 1000);
      ctx.config.modules.expeditions = true;
      await open(ctx);
      track(ctx, owner, 'expeditions_claimed', 2);
      expect(claimQuests(ctx, owner).streak).toBe(1);
    } finally { ctx.db.$client.close(); }
  });
});
