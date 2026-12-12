import { and, eq, isNull, lt, or } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { track } from '../../core/stats.js';
import { dayIndex } from '../../core/world.js';
import { rollSeason, trackSeasonAction } from './season.js';

const dailyCredits = {
  shop_purchases: { marker: 'lastShopCreditDay', stat: 'shop_season_credits' },
  income_collections: { marker: 'lastCollectionCreditDay', stat: 'collection_season_credits' },
} as const;

// Called inside the transaction that charged the order or paid the park income.
export function recordDailyAction(context: Ctx, userId: string, action: keyof typeof dailyCredits, now: number): void {
  const ctx = { ...context, now: () => now };
  if (!ctx.config.modules.daily) {
    track(ctx, userId, action, 1);
    return;
  }
  const { marker, stat } = dailyCredits[action];
  const users = schema.users;
  const day = dayIndex(now);
  const claimed = ctx.db.update(users).set({ [marker]: day })
    .where(and(eq(users.discordId, userId), or(isNull(users[marker]), lt(users[marker], day))))
    .run();
  const activity = action === 'income_collections' ? 'collect' : undefined;
  if (claimed.changes) {
    track(ctx, userId, action, 1);
    rollSeason(ctx, userId);
    trackSeasonAction(ctx, userId, stat, 1, activity);
  } else if (activity) {
    trackSeasonAction(ctx, userId, action, 1, activity);
  } else {
    track(ctx, userId, action, 1);
  }
}
