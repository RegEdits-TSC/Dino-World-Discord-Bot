import { and, eq, sql } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { logger } from '../../core/logger.js';

// Only the outer caller knows the write committed. A slash claim racing
// this check can finish it safely, including after a process restart.
export function finishDigClockChange(ctx: Ctx, targetId: string) {
  if (ctx.db.$client.inTransaction) return;
  try {
    const u = schema.users;
    const pending = and(eq(u.discordId, targetId), eq(u.digClaimPending, true));
    if (!ctx.db.select({ id: u.discordId }).from(u).where(pending).get()) return;
    ctx.db.transaction(() => {
      ctx.db.update(u).set({ digClaimPending: false, digClaimThrough: sql`max(coalesce(${u.digClaimThrough}, 0), ${ctx.now()})` })
        .where(pending).run();
    }, { behavior: 'immediate' });
  } catch {
    // The original action committed. The next slash claim can finish the check.
    logger.warn('Expedition claim clock verification delayed');
  }
}
