import { eq, and, desc, gt, inArray, isNull, sql } from 'drizzle-orm';
import { dayKeyUTC } from './clock.js';
import { schema } from './db/index.js';
import { legacyQuestTerms } from '../data/legacy-quest-terms.js';
import type { Ctx } from './context.js';

// Lifetime action counters. 'count' stats step by 1 per event; 'sum' stats add a
// quantity. Quest targets phrased as "do X n times" may only reference count stats
// (enforced by tests/daily-content.test.ts).
export const STATS = {
  dinos_fed: 'count', eggs_hatched: 'count', eggs_incubated: 'count',
  income_collected: 'sum', income_collections: 'count', collection_season_credits: 'count',
  expeditions_claimed: 'count', battles_fought: 'count', battles_won: 'count',
  stages_first_cleared: 'count', trades_completed: 'count',
  breedings_started: 'count', breedings_claimed: 'count', splices_done: 'count',
  dinos_sold: 'count', shop_purchases: 'count', shop_season_credits: 'count', lots_built: 'count',
  lots_upgraded: 'count', dinos_rescued: 'count', attractions_built: 'count',
} as const satisfies Record<string, 'count' | 'sum'>;
export type StatId = keyof typeof STATS;

// A paused Hub visit protects a date without drawing a board or starting a season.
export const HUB_VISIT_SLOT = -2;

export function hasLaterHubVisit(ctx: Ctx, userId: string, day: string): boolean {
  const q = schema.dailyQuests;
  return !!ctx.db.select({ id: q.id }).from(q)
    .where(and(eq(q.userId, userId), eq(q.slot, HUB_VISIT_SLOT), gt(q.dayKey, day))).get();
}

export function newerQuestDay(ctx: Ctx, userId: string, now: number): string | undefined {
  const q = schema.dailyQuests;
  return ctx.db.select({ day: q.dayKey }).from(q)
    .where(and(eq(q.userId, userId), gt(q.dayKey, dayKeyUTC(now))))
    .orderBy(desc(q.dayKey)).limit(1).get()?.day;
}

export function track(
  ctx: Ctx, userId: string, stat: StatId, delta: number, scope: 'normal' | 'lifetime-only' = 'normal',
): void {
  if (delta <= 0) return;
  ctx.preparePlayerProgress?.(ctx, userId);
  function increment() {
    ctx.db.insert(schema.userStats).values({ userId, stat, value: delta })
      .onConflictDoUpdate({
        target: [schema.userStats.userId, schema.userStats.stat],
        set: { value: sql`${schema.userStats.value} + ${delta}` },
      }).run();
  }
  if (scope === 'normal' && ctx.config.modules.daily) {
    increment();
    return;
  }
  // Quest progress is lifetime count minus the issued baseline. Offset this
  // increment for retained boards, including legacy terms and clock rollback.
  ctx.db.transaction(() => {
    const q = schema.dailyQuests;
    const rows = ctx.db.select({ id: q.id, questId: q.questId, terms: q.issuedDefinition }).from(q)
      .where(and(eq(q.userId, userId), isNull(q.claimedAt), gt(q.target, 0))).all();
    const ids = rows.filter(r => (r.terms ?? legacyQuestTerms(r.questId))?.stat === stat).map(r => r.id);
    if (ids.length) ctx.db.update(q).set({ baseline: sql`${q.baseline} + ${delta}` }).where(inArray(q.id, ids)).run();
    increment();
  }, { behavior: 'immediate' });
}

export function readStat(ctx: Ctx, userId: string, stat: StatId): number {
  const row = ctx.db.select().from(schema.userStats)
    .where(and(eq(schema.userStats.userId, userId), eq(schema.userStats.stat, stat))).get();
  return row?.value ?? 0;
}

export function readStats(ctx: Ctx, userId: string): Partial<Record<StatId, number>> {
  const rows = ctx.db.select().from(schema.userStats)
    .where(eq(schema.userStats.userId, userId)).all();
  return Object.fromEntries(rows.map((r) => [r.stat, r.value]));
}
