import { parkControlKey } from '../src/modules/park/control-key.js';
import { QUESTS } from '../src/data/quests.js';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { DAY_MS, ESCAPE_WARN_MS, escapeAt } from '../src/core/clock.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDb, schema } from '../src/core/db/index.js';
import { readStat, track } from '../src/core/stats.js';
import { collectIncome } from '../src/modules/park/income.js';
import { ENERGY_REGEN_MS } from '../src/data/battle/constants.js';
import { feedAll, feedCostFor } from '../src/modules/care/service.js';
import { dailyQuestPool } from '../src/modules/daily/quest-pool.js';
import { dailyModule } from '../src/modules/daily/index.js';
import { rollDailyQuests, questProgress, claimQuests } from '../src/modules/daily/service.js';
import { getOrCreateUser, toClockDinos } from '../src/modules/park/service.js';
import { hubModule } from '../src/modules/hub/index.js';
import { hubView } from '../src/modules/hub/service.js';
import { ModuleRegistry } from '../src/core/modules.js';
import { routeInteraction } from '../src/core/router.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { adminReset } from '../src/modules/admin/service.js';
import { MessageFlags } from 'discord.js';
import { fakeButton, fakeCommand, makeCtx } from './harness.js';

const daily = dailyModule.commands.find(c => c.data.name === 'daily')!;
const owner = 'park';
function park() {
  const ctx = makeCtx({ nowMs: DAY_MS + 1000 });
  getOrCreateUser(ctx, owner, owner);
  ctx.config.modules.daily = true;
  return ctx;
}
async function open(ctx: ReturnType<typeof park>) {
  const i = fakeCommand({ name: 'daily', user: owner, createdTimestamp: ctx.now() });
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

  function pausedPark() {
    const ctx = park();
    Object.assign(ctx.config.modules, { hub: true, daily: false, expeditions: true });
    ctx.db.update(schema.users).set({ lastQuestClaimAt: 1000, questStreak: 6, questStreakBest: 6, questChestDays: 6 }).run();
    return ctx;
  }

  const refresh = (ctx: ReturnType<typeof park>) => `hub:refresh:${owner}:${parkControlKey(ctx, owner)}`;

  async function routeVisit(ctx: ReturnType<typeof park>, action = 'hub', user = owner, issuedAt = ctx.now(), ephemeral = true) {
    const click = action.includes(':');
    const i = click ? fakeButton({ customId: action, user, ephemeral, createdTimestamp: issuedAt })
      : fakeCommand({ name: action, user, createdTimestamp: issuedAt });
    const interaction = i.asInteraction();
    const registry = new ModuleRegistry([hubModule, dailyModule], ctx.config.modules);
    await routeInteraction(ctx, registry, interaction, ctx.config.modules.daily ? dailyRouterHooks : undefined);
    return i;
  }

  it.each([true, false])('bridges only personally visited paused Hub days (second visit: %s)', async returned => {
    const ctx = pausedPark();
    try {
      const msg = await routeVisit(ctx);
      expect(msg.replies[0]).toMatchObject({ content: expect.stringContaining('protected for 1970-01-02'), flags: MessageFlags.Ephemeral });
      ctx.setNow(ctx.now() + 1);
      await routeVisit(ctx, `hub:open:park:${parkControlKey(ctx, owner)}`);
      expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(1);
      ctx.setNow(2 * DAY_MS + 1000);
      expect((await routeVisit(ctx, 'daily')).replies[0]).toMatchObject({ content: expect.stringContaining('private /hub'), flags: MessageFlags.Ephemeral });
      await routeVisit(ctx, refresh(ctx), 'someone-else');
      await routeVisit(ctx, refresh(ctx), owner, ctx.now(), false);
      if (returned) expect((await routeVisit(ctx, refresh(ctx))).replies[0]).toMatchObject({ content: expect.stringContaining('protected') });
      expect(questProgress(ctx, owner)).toEqual([]);
      expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
      expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(0);
      expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, owner)).get()).toMatchObject({
        questStreak: 6, questStreakBest: 6, questChestDays: 6, lastQuestClaimAt: 1000,
      });
      ctx.setNow(3 * DAY_MS + 1000);
      ctx.config.modules.daily = true;
      await routeVisit(ctx, 'daily');
      track(ctx, owner, 'expeditions_claimed', 2);
      expect(claimQuests(ctx, owner)).toMatchObject({ streak: returned ? 7 : 1, chest: { claimDays: 7 } });
      expect(claimQuests(ctx, owner).claimed).toEqual([]);
    } finally { ctx.db.$client.close(); }
  });

  it('a Hub visit leaves the ordinary draw and payout available when Daily reopens on the same date', async () => {
    const ctx = pausedPark();
    try {
      await routeVisit(ctx, `hub:open:park:${parkControlKey(ctx, owner)}`);
      ctx.config.modules.daily = true;
      const board = await routeVisit(ctx, 'daily');
      expect(JSON.stringify(board.replies)).toContain('streak is protected');
      expect(questProgress(ctx, owner).length).toBeGreaterThan(0);
      track(ctx, owner, 'expeditions_claimed', 2);
      expect(claimQuests(ctx, owner)).toMatchObject({ streak: 7, claimDays: 7 });
    } finally { ctx.db.$client.close(); }
  });

  it('credits a delayed opening to its original UTC date without protecting a missed day', async () => {
    const ctx = pausedPark();
    try {
      ctx.setNow(2 * DAY_MS + 10);
      await routeVisit(ctx, 'hub', owner, 2 * DAY_MS - 1);
      expect(ctx.db.select().from(schema.dailyQuests).all().map(q => q.dayKey)).toEqual(['1970-01-02']);
      ctx.setNow(3 * DAY_MS + 10);
      expect(JSON.stringify((await routeVisit(ctx)).replies)).not.toContain('streak is protected');
      ctx.setNow(4 * DAY_MS + 10);
      ctx.config.modules.daily = true;
      await routeVisit(ctx, 'daily');
      track(ctx, owner, 'expeditions_claimed', 2);
      expect(claimQuests(ctx, owner).streak).toBe(1);
    } finally { ctx.db.$client.close(); }
  });

  it.each([['hub', 20], ['refresh', 20], ['hub', -20], ['refresh', -20]] as const)(
    'reconciles consecutive private visits dispatched in reverse across midnight (%s, host offset %i ms)', async (action, offset) => {
    const ctx = pausedPark();
    try {
      expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, owner)).get()).toMatchObject({ hubOpenedAt: null, foodOrdersAfter: null });
      ctx.setNow(2 * DAY_MS + offset);
      const visit = action === 'refresh' ? refresh(ctx) : action;
      await routeVisit(ctx, visit, owner, 2 * DAY_MS + 1);
      const reconciled = await routeVisit(ctx, visit, owner, 2 * DAY_MS - 1);
      expect(reconciled.replies[0]).toMatchObject({ content: expect.stringContaining('1970-01-02 and 1970-01-03') });
      ctx.setNow(3 * DAY_MS);
      ctx.config.modules.daily = true;
      await routeVisit(ctx, 'daily');
      track(ctx, owner, 'expeditions_claimed', 2);
      expect(claimQuests(ctx, owner)).toMatchObject({ streak: 7, chest: { claimDays: 7 } });
    } finally { ctx.db.$client.close(); }
  });

  it('keeps a protected predecessor when the next two visits arrive in reverse', async () => {
    const ctx = pausedPark();
    try {
      await routeVisit(ctx);
      ctx.setNow(3 * DAY_MS + 100);
      await routeVisit(ctx, 'hub', owner, 3 * DAY_MS + 1);
      const earlier = await routeVisit(ctx, 'hub', owner, 3 * DAY_MS - 1);
      expect(JSON.stringify(earlier.replies)).toContain('1970-01-03 and 1970-01-04');
      ctx.setNow(4 * DAY_MS + 100);
      ctx.config.modules.daily = true;
      await open(ctx);
      track(ctx, owner, 'expeditions_claimed', 2);
      expect(claimQuests(ctx, owner)).toMatchObject({ streak: 7, claimDays: 7 });
    } finally { ctx.db.$client.close(); }
  });

  it('uses the Discord visit date when the paused Hub opens just ahead of the host clock', async () => {
    const ctx = pausedPark();
    try {
      preparePausedClaims(ctx, false);
      ctx.setNow(2 * DAY_MS - 1);
      const hub = await routeVisit(ctx, 'hub', owner, 2 * DAY_MS + 1);
      expect(JSON.stringify(hub.replies)).not.toMatch(/hubdaily:|ready to claim before UTC midnight/);
      expect(ctx.db.select().from(schema.dailyQuests).all()).toMatchObject([{ dayKey: '1970-01-03', slot: -2 }]);
      expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(0);
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
    } finally { ctx.db.$client.close(); }
  });

  it.each([['hub', false, 1], ['hub', true, 2], ['daily', false, 1]] as const)(
    'hides stale quest prompts on /%s (paused %s, Discord ahead %i days)', async (action, paused, offset) => {
      const ctx = pausedPark();
      try {
        preparePausedClaims(ctx, false);
        ctx.config.modules.daily = !paused;
        ctx.setNow(2 * DAY_MS - 1);
        const writes = () => ctx.db.$client.prepare('SELECT total_changes() AS n').get();
        const before = writes();
        const view = await routeVisit(ctx, action, owner, (1 + offset) * DAY_MS + 1);
        if (action === 'daily') expect(writes()).toEqual(before);
        expect(view.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
        expect(JSON.stringify(view.replies)).not.toMatch(/hubdaily:|daily:claim:|ready to claim before UTC midnight/);
        if (action === 'daily') expect(JSON.stringify(view.replies)).toContain('clock');
        expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(0);
        expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
      } finally { ctx.db.$client.close(); }
    });

  it.each([true, false])('makes one clock decision before preparing /daily (initially behind: %s)', async behind => {
    const ctx = park();
    try {
      ctx.config.modules.expeditions = true;
      const click = 2 * DAY_MS;
      const before = ctx.db.$client.prepare('SELECT total_changes() AS n').get();
      const clock = vi.spyOn(ctx, 'now').mockReturnValue(behind ? click : click - 1)
        .mockReturnValueOnce(behind ? click - 1 : click);
      const view = await routeVisit(ctx, 'daily', owner, click);
      clock.mockRestore();
      if (behind) {
        expect(JSON.stringify(view.replies)).toContain('clock');
        expect(ctx.db.$client.prepare('SELECT total_changes() AS n').get()).toEqual(before);
      } else {
        expect(JSON.stringify(view.replies)).toContain('daily:claim:park:1970-01-03:');
        expect(ctx.db.select().from(schema.dailyQuests).all().map(q => q.dayKey)).toContain('1970-01-03');
      }
    } finally { ctx.db.$client.close(); }
  });

  it('acknowledges a reconciled Back to Hub click privately without editing its receipt', async () => {
    const ctx = pausedPark();
    try {
      ctx.setNow(2 * DAY_MS + 20);
      await routeVisit(ctx, 'hub', owner, 2 * DAY_MS + 1);
      const old = await routeVisit(ctx, refresh(ctx), owner, 2 * DAY_MS - 1);
      expect(old.replyKinds).toEqual(['reply']);
      expect(old.replies[0]).toMatchObject({ content: expect.stringContaining('1970-01-02 and 1970-01-03'), flags: MessageFlags.Ephemeral });
      expect(old.replies[0]).not.toHaveProperty('attachments');
    } finally { ctx.db.$client.close(); }
  });

  it('retains the predecessor for a delayed visit even if a later board already exists', async () => {
    const ctx = pausedPark();
    try {
      await routeVisit(ctx);
      ctx.setNow(3 * DAY_MS + 10);
      rollDailyQuests(ctx, owner);
      await routeVisit(ctx, refresh(ctx), owner, 3 * DAY_MS - 1);
      ctx.config.modules.daily = true;
      track(ctx, owner, 'expeditions_claimed', 2);
      expect(claimQuests(ctx, owner)).toMatchObject({ streak: 7, chest: { claimDays: 7 } });
    } finally { ctx.db.$client.close(); }
  });

  it('preserves an already completed board through a pause and pays it once after same-day reopening', async () => {
    const ctx = pausedPark();
    try {
      ctx.config.modules.daily = true;
      issue(ctx, 'expedition_1');
      track(ctx, owner, 'expeditions_claimed', 1);
      ctx.config.modules.daily = false;
      await routeVisit(ctx);
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
      ctx.config.modules.daily = true;
      await routeVisit(ctx, 'daily');
      expect(claimQuests(ctx, owner)).toMatchObject({ streak: 7, claimDays: 7 });
      expect(claimQuests(ctx, owner).claimed).toHaveLength(0);
    } finally { ctx.db.$client.close(); }
  });

  it('clears protection at reset and requires a new owner interaction for the replacement park', async () => {
    const ctx = pausedPark();
    try {
      const before = ctx.now();
      await routeVisit(ctx);
      const oldRefresh = refresh(ctx);
      adminReset(ctx, owner, before + 1);
      expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
      ctx.setNow(before + 3);
      ctx.db.update(schema.users).set({ lastQuestClaimAt: 1000, questStreak: 4 }).run();
      for (const when of [before, ctx.now()]) {
        const stale = await routeVisit(ctx, oldRefresh, owner, when);
        expect(stale.replyKinds).toEqual(['reply']);
        expect(stale.replies[0]).toMatchObject({ content: expect.stringContaining('/hub') });
        expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
      }
      expect((await routeVisit(ctx)).replies[0]).toMatchObject({ content: expect.stringContaining('protected') });
    } finally { ctx.db.$client.close(); }
  });

  function issue(ctx: ReturnType<typeof park>, questId: string, slot = 0, legacy = false) {
    const def = QUESTS.find(q => q.id === questId)!;
    ctx.db.insert(schema.dailyQuests).values({ userId: owner, dayKey: '1970-01-02', slot,
      questId, issuedDefinition: legacy ? null : def, baseline: 0, target: Number(def.target) }).run();
  }

  function preparePausedClaims(ctx: ReturnType<typeof park>, legacy: boolean) {
    ctx.config.modules.daily = true;
    issue(ctx, 'expedition_1', 0, legacy);
    issue(ctx, 'expedition_2', 1, legacy);
    track(ctx, owner, 'expeditions_claimed', 1);
    ctx.config.modules.daily = false;
  }

  it.each([false, true])('freezes issued progress and pays only the earned quest and chest (legacy %s)', async legacy => {
    const ctx = pausedPark();
    try {
      preparePausedClaims(ctx, legacy);
      track(ctx, owner, 'expeditions_claimed', 1);
      expect(questProgress(ctx, owner).map(v => [v.progress, v.complete])).toEqual([[1, true], [1, false]]);
      expect(readStat(ctx, owner, 'expeditions_claimed')).toBe(2);
      for (const action of ['daily', 'daily:claim:park']) {
        const hint = await routeVisit(ctx, action);
        expect(hint.replies[0]).toMatchObject({ content: expect.stringContaining('**Claim dailies** before UTC midnight'), flags: MessageFlags.Ephemeral });
        expect(JSON.stringify(hint.replies)).toContain('private /hub');
        expect(ctx.db.select().from(schema.dailyQuests).all().map(q => q.slot)).toEqual([0, 1]);
      }
      expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(0);
      const hub = await routeVisit(ctx);
      const id = JSON.stringify(hub.replies).match(/hubdaily:[^"]+/)?.[0];
      expect(id).toBeDefined();
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
      await routeVisit(ctx, id!, 'another');
      await routeVisit(ctx, id!, owner, ctx.now(), false);
      expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(0);
      const receipt = await routeVisit(ctx, id!);
      expect(receipt.deferOpts).toEqual([{ kind: 'reply', flags: MessageFlags.Ephemeral }]);
      expect(JSON.stringify(receipt.replies)).toContain('Quests claimed');
      await routeVisit(ctx, id!);
      expect(ctx.db.select().from(schema.txLog).all().filter(row => row.foodId === null).map(row => row.reason)).toEqual(['quest:daily', 'quest:chest']);
      expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, owner)).get()).toMatchObject({ questStreak: 7, questChestDays: 7 });
      expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(1);
      expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
      ctx.config.modules.daily = true;
      track(ctx, owner, 'expeditions_claimed', 1);
      const resumed = claimQuests(ctx, owner);
      expect(resumed.claimed.map(q => q.def.id)).toEqual(['expedition_2']);
      expect(resumed).toMatchObject({ streak: 7, claimDays: 7, chest: null });
    } finally { ctx.db.$client.close(); }
  });

  it.each(['midnight', 'reset', 'reopened', 'disabled Hub'])('expires an old paused quest card after %s', async mode => {
    const ctx = pausedPark();
    try {
      preparePausedClaims(ctx, false);
      const id = JSON.stringify((await routeVisit(ctx)).replies).match(/hubdaily:[^"]+/)![0];
      if (mode === 'reset') { adminReset(ctx, owner); preparePausedClaims(ctx, false); }
      if (mode === 'midnight') ctx.setNow(2 * DAY_MS);
      if (mode === 'reopened') ctx.config.modules.daily = true;
      if (mode === 'disabled Hub') ctx.config.modules.hub = false;
      await routeVisit(ctx, id);
      expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(0);
      expect(ctx.db.select().from(schema.txLog).all().filter(row => row.reason === 'quest:daily')).toEqual([]);
    } finally { ctx.db.$client.close(); }
  });

  it.each(['midnight', 'receipt failure'])('rechecks the paused payout after Discord acknowledgement (%s)', async mode => {
    const ctx = pausedPark();
    try {
      preparePausedClaims(ctx, false);
      const id = JSON.stringify((await routeVisit(ctx)).replies).match(/hubdaily:[^"]+/)![0];
      const i = fakeButton({ customId: id, user: owner, ephemeral: true, createdTimestamp: ctx.now() });
      const click = i.asInteraction();
      if (!click.isButton()) throw new Error('expected button');
      if (mode === 'midnight') {
        const defer = click.deferReply.bind(click);
        vi.spyOn(click, 'deferReply').mockImplementationOnce(async options => {
          const receipt = await defer(options);
          ctx.setNow(2 * DAY_MS);
          return receipt;
        });
      } else vi.spyOn(click, 'editReply').mockRejectedValueOnce(new Error('synthetic edit failure'));
      await routeInteraction(ctx, new ModuleRegistry([hubModule, dailyModule], ctx.config.modules), click);
      if (mode === 'receipt failure') {
        expect(i.replies[0]).toMatchObject({ content: expect.stringContaining('credited'), flags: MessageFlags.Ephemeral });
        await routeVisit(ctx, id);
      }
      expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(mode === 'midnight' ? 0 : 1);
    } finally { ctx.db.$client.close(); }
  });

  it.each([true, false])('rejects a click Discord dates after midnight even if the host rolls back (paused: %s)', async paused => {
    const ctx = pausedPark();
    try {
      preparePausedClaims(ctx, false);
      ctx.config.modules.daily = !paused;
      const id = hubView(ctx, owner).find(s => s.id === 'daily-claimable')!.control!.customId;
      ctx.setNow(2 * DAY_MS);
      await routeVisit(ctx, id);
      ctx.setNow(2 * DAY_MS - 500);
      for (const at of [2 * DAY_MS + 1, NaN]) {
        const click = await routeVisit(ctx, id, owner, at);
        expect(JSON.stringify(click.replies)).toContain('expired');
        expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(0);
        expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
      }
    } finally { ctx.db.$client.close(); }
  });

  it('remembers paused visits without a prior board or streak and never issues a backdated board', async () => {
    const ctx = park();
    try {
      Object.assign(ctx.config.modules, { daily: false, hub: true, expeditions: true });
      for (let day = 1; day <= 10; day++) {
        ctx.setNow(day * DAY_MS + 1000);
        expect(JSON.stringify((await routeVisit(ctx)).replies)).not.toContain('streak is protected');
      }
      ctx.setNow(9 * DAY_MS + 2000);
      ctx.config.modules.daily = true;
      expect((await open(ctx)).components).toEqual([]);
      expect(ctx.db.select().from(schema.dailyQuests).all().length).toBeLessThanOrEqual(2);
      expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(0);
      ctx.setNow(10 * DAY_MS + 2000);
      await open(ctx);
      track(ctx, owner, 'expeditions_claimed', 2);
      expect(claimQuests(ctx, owner)).toMatchObject({ streak: 1, claimDays: 1 });
    } finally { ctx.db.$client.close(); }
  });

  it.each([true, false])('hides expired quests after a clock correction (active streak: %s)', async streak => {
    const ctx = pausedPark();
    try {
      if (!streak) ctx.db.update(schema.users).set({ lastQuestClaimAt: 0, questStreak: 0, questChestDays: 0 }).run();
      preparePausedClaims(ctx, false);
      await routeVisit(ctx);
      ctx.setNow(2 * DAY_MS + 1000);
      await routeVisit(ctx);
      ctx.setNow(DAY_MS + 2000);
      expect(hubView(ctx, owner).find(s => s.id === 'daily-claimable')).toBeUndefined();
      ctx.config.modules.daily = true;
      expect(hubView(ctx, owner).find(s => s.id === 'daily-claimable')).toBeUndefined();
      expect(JSON.stringify((await routeVisit(ctx, 'daily')).replies)).not.toContain('daily:claim:');
      expect(claimQuests(ctx, owner).claimed).toEqual([]);
      expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(0);
    } finally { ctx.db.$client.close(); }
  });

  it('keeps the same Claim through a pause and separate payouts on one board', async () => {
    const ctx = pausedPark();
    try {
      preparePausedClaims(ctx, false);
      ctx.config.modules.daily = true;
      const id = (await open(ctx)).components[0].components[0].custom_id;
      ctx.config.modules.daily = false;
      expect(JSON.stringify((await routeVisit(ctx, id)).replies)).toContain('private /hub');
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
      const paused = JSON.stringify((await routeVisit(ctx)).replies).match(/hubdaily:[^"]+/)![0];
      await routeVisit(ctx, paused);
      ctx.config.modules.daily = true;
      track(ctx, owner, 'expeditions_claimed', 1);
      expect((await open(ctx)).components[0].components[0].custom_id).toBe(id);
      expect(JSON.stringify((await routeVisit(ctx, id)).replies)).toContain('Quests claimed');
      expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(1);
      expect(questProgress(ctx, owner).every(q => q.row.claimedAt !== null)).toBe(true);
    } finally { ctx.db.$client.close(); }
  });

  it('does not draw a board when yesterday’s Claim is the first click after midnight', async () => {
    const ctx = park();
    try {
      ctx.config.modules.expeditions = true;
      const id = (await open(ctx)).components[0].components[0].custom_id;
      const before = ctx.db.select().from(schema.dailyQuests).all();
      ctx.setNow(2 * DAY_MS);
      expect(JSON.stringify((await routeVisit(ctx, id)).replies)).toContain('/daily');
      expect(ctx.db.select().from(schema.dailyQuests).all()).toEqual(before);
    } finally { ctx.db.$client.close(); }
  });

  it.each(['yesterday', 'legacy', 'public', 'wrong park', 'replaced board', 'malformed'])('rejects a %s Claim without preparing or paying a park', async mode => {
    const ctx = park();
    try {
      Object.assign(ctx.config.modules, { hub: true, expeditions: true });
      issue(ctx, 'expedition_1');
      track(ctx, owner, 'expeditions_claimed', 1);
      const original = (await open(ctx)).components[0].components[0].custom_id;
      expect(hubView(ctx, owner).find(s => s.id === 'daily-claimable')?.control?.customId).toBe(original);
      if (mode === 'yesterday') {
        ctx.setNow(2 * DAY_MS);
        await open(ctx);
        track(ctx, owner, 'expeditions_claimed', 2);
      }
      if (mode === 'wrong park' || mode === 'replaced board') {
        if (mode === 'wrong park') adminReset(ctx, owner);
        else ctx.db.delete(schema.dailyQuests).run();
        issue(ctx, 'expedition_1');
        track(ctx, owner, 'expeditions_claimed', 1);
      }
      const id = mode === 'legacy' ? 'daily:claim:park' : mode === 'malformed' ? original + ':extra' : original;
      const writes = () => ctx.db.$client.prepare('SELECT total_changes() AS n').get();
      const before = writes();
      const reply = await routeVisit(ctx, id, owner, ctx.now(), mode !== 'public');
      expect(reply.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/daily') });
      expect(writes()).toEqual(before);
      expect(ctx.db.select().from(schema.questChestDates).all()).toHaveLength(0);
      const current = hubView(ctx, owner).find(s => s.id === 'daily-claimable')!.control!.customId;
      expect(JSON.stringify((await routeVisit(ctx, current)).replies)).toContain('Quests claimed');
      await routeVisit(ctx, current);
      expect(ctx.db.select().from(schema.txLog).all().filter(r => r.reason === 'quest:daily' && r.foodId === null)).toHaveLength(1);
    } finally { ctx.db.$client.close(); }
  });

  it('rolls frozen quest progress back together with a failed lifetime counter increment', () => {
    const ctx = pausedPark();
    try {
      preparePausedClaims(ctx, false);
      const before = questProgress(ctx, owner);
      ctx.db.$client.exec("CREATE TRIGGER fail_paused_count BEFORE UPDATE ON user_stats BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
      expect(() => track(ctx, owner, 'expeditions_claimed', 1)).toThrow('synthetic failure');
      expect(questProgress(ctx, owner)).toEqual(before);
    } finally { ctx.db.$client.close(); }
  });

  it.each([false, true])('preserves issued hatch progress and bridges only a personally opened pause (open %s)', async opened => {
    const ctx = park();
    try {
      ctx.db.update(schema.users).set({ lastQuestClaimAt: 1000, questStreak: 6, questStreakBest: 6, questChestDays: 6 }).run();
      ctx.config.modules.hatchery = true;
      issue(ctx, 'hatch_3');
      track(ctx, owner, 'eggs_hatched', 1);
      const issued = questProgress(ctx, owner)[0];
      ctx.config.modules.hatchery = false;
      rollDailyQuests(ctx, owner);
      if (opened) {
        const card = await open(ctx);
        expect(card.embeds[0].description).toContain('Paused · Hatch 3 eggs. 1/3');
        expect(card.embeds[0].description).toContain('streak is protected');
        expect(card.components).toEqual([]);
        await open(ctx);
        ctx.config.modules.hatchery = true;
        const restored = await open(ctx);
        expect(restored.embeds[0].description).not.toContain('Paused');
        expect(questProgress(ctx, owner)[0]).toEqual(issued);
        ctx.config.modules.hatchery = false;
      }
      expect(claimQuests(ctx, owner).claimed).toEqual([]);
      expect(ctx.db.select().from(schema.txLog).all()).toEqual([]);
      expect(ctx.db.select().from(schema.users).get()).toMatchObject({ questStreak: 6, questChestDays: 6 });
      ctx.setNow(2 * DAY_MS + 1000);
      ctx.config.modules.expeditions = true;
      await open(ctx);
      expect(questProgress(ctx, owner).some(q => q.row.id === issued.row.id)).toBe(false);
      track(ctx, owner, 'expeditions_claimed', 3);
      const paid = claimQuests(ctx, owner);
      expect(paid.streak).toBe(opened ? 7 : 1);
      expect(paid.chest?.claimDays).toBe(7);
    } finally { ctx.db.$client.close(); }
  });

  it('awards the normal single paid day when a paused quest resumes before midnight', async () => {
    const ctx = park();
    try {
      ctx.db.update(schema.users).set({ lastQuestClaimAt: 1000, questStreak: 6, questChestDays: 6 }).run();
      issue(ctx, 'hatch_3');
      track(ctx, owner, 'eggs_hatched', 1);
      expect((await open(ctx)).embeds[0].description).toContain('streak is protected');
      ctx.config.modules.hatchery = true;
      track(ctx, owner, 'eggs_hatched', 2);
      const paid = claimQuests(ctx, owner);
      expect(paid).toMatchObject({ streak: 7, claimDays: 7, rewards: { cash: 700, shards: 7 } });
      expect(paid.chest?.claimDays).toBe(7);
      expect(claimQuests(ctx, owner).claimed).toEqual([]);
    } finally { ctx.db.$client.close(); }
  });

  it('keeps a mixed board and pays completed legacy terms once after a module is disabled', async () => {
    const ctx = park();
    try {
      ctx.db.update(schema.users).set({ lastQuestClaimAt: 1000, questStreak: 6 }).run();
      ctx.config.modules.expeditions = true;
      issue(ctx, 'hatch_1', 0, true);
      issue(ctx, 'expedition_1', 1);
      const mixed = await open(ctx);
      expect(mixed.embeds[0].description).toContain('Paused · Hatch an egg');
      expect(mixed.embeds[0].description).not.toContain('streak is protected');
      ctx.config.modules.hatchery = true;
      track(ctx, owner, 'eggs_hatched', 1);
      ctx.config.modules.hatchery = ctx.config.modules.expeditions = false;
      const ready = await open(ctx);
      expect(ready.embeds[0].description).toContain('✅ Hatch an egg.');
      expect(ready.embeds[0].description).toContain('Paused · Claim an expedition');
      expect(ready.embeds[0].description).not.toContain('streak is protected');
      expect(ready.components).toHaveLength(1);
      const paid = claimQuests(ctx, owner);
      expect(paid.rewards).toMatchObject({ cash: 300, shards: 3 });
      expect(paid.streak).toBe(7);
      expect(claimQuests(ctx, owner).claimed).toEqual([]);
    } finally { ctx.db.$client.close(); }
  });

  it('keeps feeding playable through the park or a reachable Hub feed control', async () => {
    const ctx = park();
    try {
      issue(ctx, 'feed_3');
      ctx.config.modules.park = true;
      expect((await open(ctx)).embeds[0].description).not.toContain('Paused');
      ctx.config.modules.park = false;
      ctx.config.modules.hub = true;
      expect((await open(ctx)).embeds[0].description).toContain('Paused');
      housed(ctx);
      const earlierCard = hubView(ctx, owner).find(s => s.id === 'daily-feed')!.control!.customId;
      const until = escapeAt(toClockDinos(ctx, owner).clockDinos[0])!;
      const time = until - ESCAPE_WARN_MS;
      // Keep the issued board on the same UTC day while moving the housing clock.
      ctx.db.update(schema.dinos).set({ lastFedAt: 2 * ctx.now() - time }).run();
      expect((await open(ctx)).embeds[0].description).not.toContain('Paused');
      // An old escape-warning card and the fresh quest control run the same park-bound action.
      const warningCard = hubView(ctx, owner).find(s => s.id === 'dinos-at-risk')!.control!.customId;
      ctx.db.update(schema.dinos).set({ lastFedAt: ctx.now(), hunger: 50 }).run();
      expect(hubView(ctx, owner).some(s => s.id === 'dinos-at-risk')).toBe(false);
      expect(hubView(ctx, owner).find(s => s.id === 'daily-feed')?.control?.customId).toBe(warningCard);
      expect(warningCard).toBe(earlierCard);
      expect((await open(ctx)).embeds[0].description).not.toContain('Paused');
      const meal = fakeButton({ customId: warningCard, user: owner, ephemeral: true });
      await hubModule.components[0].execute(ctx, meal.asInteraction() as import('discord.js').ButtonInteraction);
      expect(questProgress(ctx, owner)[0].progress).toBe(1);
      ctx.db.delete(schema.foodInventory).run();
      expect((await open(ctx)).embeds[0].description).toContain('Paused');
    } finally { ctx.db.$client.close(); }
  });

  it('locks before reading a milestone claim across separate database connections', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dino-quest-claim-'));
    const path = join(dir, 'game.db');
    const first = makeCtx({ db: createDb(path), nowMs: 2 * DAY_MS });
    first.config.modules.daily = true;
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
