import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { DAY_MS } from '../src/core/clock.js';
import { schema } from '../src/core/db/index.js';
import { track } from '../src/core/stats.js';
import { dailyModule } from '../src/modules/daily/index.js';
import { rollDailyQuests, questProgress, claimQuests } from '../src/modules/daily/service.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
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
      ctx.db.update(schema.users).set({ lastQuestClaimAt: 1000, questStreak: 6, questStreakBest: 6 }).run();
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
      expect(paid.chest?.streak ?? null).toBe(secondOpen ? 7 : null);
      expect(claimQuests(ctx, owner).claimed).toEqual([]);
    } finally { ctx.db.$client.close(); }
  });

  it('cannot revive a streak that lapsed before the first empty board', async () => {
    const ctx = park();
    try {
      ctx.db.update(schema.users).set({ lastQuestClaimAt: 1000, questStreak: 6, questStreakBest: 6 }).run();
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
