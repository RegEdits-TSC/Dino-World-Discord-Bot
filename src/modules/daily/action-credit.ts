import { and, eq, isNull, lt, or } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { track } from '../../core/stats.js';
import { dayIndex } from '../../core/world.js';
import { rollSeason } from './season.js';

const dailyCredits = {
  shop_purchases: { marker: 'lastShopCreditDay', stat: 'shop_season_credits' },
  income_collections: { marker: 'lastCollectionCreditDay', stat: 'collection_season_credits' },
} as const;

// Called inside the transaction that charged the order or paid the park income.
export function recordDailyAction(context: Ctx, userId: string, action: keyof typeof dailyCredits, now: number): void {
  const ctx = { ...context, now: () => now };
  track(ctx, userId, action, 1);
  if (!ctx.config.modules.daily) return;
  const { marker, stat } = dailyCredits[action];
  const users = schema.users;
  const day = dayIndex(now);
  const claimed = ctx.db.update(users).set({ [marker]: day })
    .where(and(eq(users.discordId, userId), or(isNull(users[marker]), lt(users[marker], day))))
    .run();
  if (claimed.changes) {
    rollSeason(ctx, userId);
    track(ctx, userId, stat, 1);
  }
}
