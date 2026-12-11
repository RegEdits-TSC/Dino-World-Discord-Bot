import { eq } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import * as schema from '../../core/db/schema.js';
import { incomeBetween } from '../../core/clock.js';
import { track } from '../../core/stats.js';
import { capHours, facilityBonusPct, toClockDinos, type User, type Lot } from './clock-state.js';

export interface IncomePark {
  clockDinos: ReturnType<typeof toClockDinos>['clockDinos'];
  lots: Lot[];
  user: Pick<User, 'incomeWindowStart' | 'lastCollectAt' | 'incomeSettledAt' | 'pendingParkCash'>;
}

export function incomeCapAt(user: IncomePark['user'], lots: Lot[]): number {
  return (user.incomeWindowStart ?? user.lastCollectAt) + capHours(lots) * 3_600_000;
}

function unsettledCash({ clockDinos, lots, user }: IncomePark, now: number): number {
  const bonus = facilityBonusPct(lots);
  const from = user.incomeSettledAt ?? user.lastCollectAt;
  const end = Math.min(now, incomeCapAt(user, lots));
  return user.pendingParkCash + incomeBetween(clockDinos, bonus, from, end);
}

function wholeCash(amount: number): number {
  // Adding independently integrated segments can land a few ulps below a whole dollar.
  return Math.floor(amount + Number.EPSILON * Math.max(1, amount) * 8);
}

export function collectibleIncome(park: IncomePark, now: number): number {
  return wholeCash(unsettledCash(park, now));
}

export function pendingIncome(ctx: Ctx, userId: string): number {
  return collectibleIncome(toClockDinos(ctx, userId), ctx.now());
}

function earningNow(park: IncomePark, now: number): boolean {
  return incomeBetween(park.clockDinos, facilityBonusPct(park.lots), now, now + 1) > 0;
}

/** Bank the old roster's earnings and apply the change under one writer lock. */
export function withIncomeChange<T>(ctx: Ctx, owners: string[], change: (now: number) => T): T {
  return ctx.db.transaction(() => {
    const now = ctx.now();
    const cappedWithoutCash: Array<{ id: string; productive: boolean }> = [];
    for (const id of owners) {
      const park = toClockDinos(ctx, id);
      if (!park.user) continue; // The action reports its normal ownership or missing-park error.
      const pending = unsettledCash(park, now);
      if (wholeCash(pending) === 0 && now >= incomeCapAt(park.user, park.lots)) {
        cappedWithoutCash.push({ id, productive: earningNow(park, now) });
      }
      ctx.db.update(schema.users).set({
        pendingParkCash: pending,
        incomeSettledAt: Math.max(now, park.user.incomeSettledAt ?? park.user.lastCollectAt),
      }).where(eq(schema.users.discordId, id)).run();
    }
    const result = change(now);
    for (const { id, productive } of cappedWithoutCash) {
      const updated = toClockDinos(ctx, id);
      const capReopened = incomeCapAt(updated.user, updated.lots) > now;
      if ((!productive || capReopened) && earningNow(updated, now)) {
        const start = Math.max(now, updated.user.incomeSettledAt ?? now);
        ctx.db.update(schema.users).set({ incomeWindowStart: start }).where(eq(schema.users.discordId, id)).run();
      }
    }
    return result;
  }, { behavior: 'immediate' });
}

export function collectIncome(ctx: Ctx, userId: string): { amount: number } {
  return ctx.db.transaction(() => {
    const now = ctx.now();
    const park = toClockDinos(ctx, userId);
    const pending = unsettledCash(park, now);
    const amount = wholeCash(pending);
    if (amount > 0) {
      ctx.economy.apply(userId, { cash: amount }, 'collect', now);
      const start = Math.max(now, park.user.incomeSettledAt ?? park.user.lastCollectAt);
      ctx.db.update(schema.users).set({
        lastCollectAt: now, incomeWindowStart: start > now ? start : null, incomeSettledAt: start,
        pendingParkCash: Math.max(0, pending - amount),
      }).where(eq(schema.users.discordId, userId)).run();
      track(ctx, userId, 'income_collected', amount);
      track(ctx, userId, 'income_collections', 1);
    }
    return { amount };
  }, { behavior: 'immediate' });
}
