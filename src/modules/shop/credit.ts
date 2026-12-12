import { and, eq, isNull, lt, or } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { track } from '../../core/stats.js';
import { dayIndex } from '../../core/world.js';
import { rollSeason } from '../daily/season.js';

// Called inside the purchase transaction, after charging and checking any receipt.
export function recordShopPurchase(context: Ctx, userId: string, now: number): void {
  const ctx = { ...context, now: () => now };
  track(ctx, userId, 'shop_purchases', 1);
  if (!ctx.config.modules.daily) return;
  const day = dayIndex(now);
  const users = schema.users;
  const claimed = ctx.db.update(users).set({ lastShopCreditDay: day })
    .where(and(eq(users.discordId, userId), or(isNull(users.lastShopCreditDay), lt(users.lastShopCreditDay, day))))
    .run();
  if (claimed.changes) {
    rollSeason(ctx, userId);
    track(ctx, userId, 'shop_season_credits', 1);
  }
}
