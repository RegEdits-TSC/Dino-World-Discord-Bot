import { and, eq, gt } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { dayIndex } from '../../core/world.js';

export const KEEPER_DAYS = 18;
const activities = {
  feed: { bit: 1, module: 'care', label: 'Feed a hungry housed dinosaur' },
  hatch: { bit: 2, module: 'hatchery', label: 'Hatch an egg' },
  explore: { bit: 4, module: 'expeditions', label: 'Claim a returning expedition' },
  collect: { bit: 8, module: 'park', label: 'Collect paying park income' },
} as const;
export type KeeperActivity = keyof typeof activities;
type SeasonRow = typeof schema.seasonProgress.$inferSelect;

export function keeperAvailable(ctx: Ctx, season: number): boolean {
  if (!ctx.config.modules.daily) return false;
  const release = ctx.db.select().from(schema.keeperRelease).where(eq(schema.keeperRelease.id, 1)).get();
  return !!release && season >= release.firstSeason;
}

export function hasNewerSeason(ctx: Ctx, userId: string, season: number): boolean {
  const progress = schema.seasonProgress;
  return !!ctx.db.select({ season: progress.seasonIndex }).from(progress)
    .where(and(eq(progress.userId, userId), gt(progress.seasonIndex, season))).limit(1).get();
}

// The caller owns the same SQLite writer transaction as the qualifying action.
export function markKeeperActivity(ctx: Ctx, row: SeasonRow, activity: KeeperActivity): void {
  const { bit, module } = activities[activity];
  const day = dayIndex(ctx.now());
  if (!ctx.config.modules[module] || row.keeperDays >= KEEPER_DAYS || (row.keeperDay !== null && day < row.keeperDay)) return;
  const previous = row.keeperDay === day ? row.keeperActions : 0;
  if ((previous & bit) !== 0) return;
  // A nonzero power of two means exactly one different activity was already recorded.
  const completesDay = previous !== 0 && (previous & (previous - 1)) === 0;
  ctx.db.update(schema.seasonProgress).set({
    keeperDay: day, keeperActions: previous | bit, keeperDays: row.keeperDays + Number(completesDay),
  }).where(and(eq(schema.seasonProgress.userId, row.userId), eq(schema.seasonProgress.seasonIndex, row.seasonIndex))).run();
}

export function keeperDetails(ctx: Ctx, row: SeasonRow): string {
  if (row.badgeAt !== null) return 'You earned this season’s badge. Ordinary points still unlock season rewards.';
  const day = dayIndex(ctx.now());
  if (row.keeperDay !== null && day < row.keeperDay) {
    return `**Season badge · ${row.keeperDays}/${KEEPER_DAYS} keeper days**\nThe park clock is before your last recorded keeper date. Your progress is saved. Check again when the clock catches up.`;
  }
  const today = row.keeperDay === day ? row.keeperActions : 0;
  const reachable = Object.values(activities).filter(a => ctx.config.modules[a.module] || (today & a.bit) !== 0);
  const lines = reachable.map(a => `${(today & a.bit) !== 0 ? 'Done' : 'Available'} — ${a.label}`);
  const marked = Object.values(activities).filter(a => (today & a.bit) !== 0).length;
  const status = marked >= 2 ? 'Today’s keeper day is complete.'
    : reachable.length < 2 ? 'Too few activities are enabled to earn today’s keeper credit.'
    : marked === 1 ? 'One more different activity earns today’s credit.' : 'Complete two different activities today.';
  return [`**Season badge · ${row.keeperDays}/${KEEPER_DAYS} keeper days**`,
    status, 'The checklist resets at midnight UTC. Missed days keep your progress.',
    ...lines, 'You can also earn this badge at 800 season points. Rewards use ordinary points.'].join('\n');
}
