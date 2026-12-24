import { eq } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import * as schema from '../../core/db/schema.js';
import { incomeBetween } from '../../core/clock.js';
import { newerQuestDay, track } from '../../core/stats.js';
import { recordDailyAction } from '../daily/action-credit.js';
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

// Project a feasible collection schedule on the current roster. Collecting at each
// cap preserves the window and its fractional carry. An earlier $1 payout can
// split a future payment into two, but cash already banked now is indivisible.
export function incomeOpportunities(park: IncomePark, now: number, until: number) {
  const initial = wholeCash(unsettledCash(park, now));
  let total = 0;
  let payments = 0;
  let at = now;
  for (;;) {
    const amount = unsettledCash(park, at);
    const paid = wholeCash(amount);
    if (paid > 0) {
      payments++;
      total += paid;
      const start = settlementTime(park, at);
      park = { ...park, user: { lastCollectAt: at, incomeWindowStart: start,
        incomeSettledAt: start, pendingParkCash: Math.max(0, amount - paid) } };
    }
    const next = Math.min(until, incomeCapAt(park.user, park.lots));
    if (next <= at) break;
    at = next;
  }
  return { total, twice: payments >= 2 || (initial === 0 && total >= 2) };
}

// A dashboard already holds the roster and balance for its snapshot.
export function pendingIncome(ctx: Ctx, source: string | IncomePark): number {
  return collectibleIncome(typeof source === 'string' ? toClockDinos(ctx, source) : source, ctx.now());
}

function settlementTime(park: IncomePark, now: number): number {
  return Math.max(now, park.user.incomeSettledAt ?? park.user.lastCollectAt);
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
      const start = settlementTime(park, now);
      if (wholeCash(pending) === 0 && start >= incomeCapAt(park.user, park.lots)) {
        cappedWithoutCash.push({ id, productive: earningNow(park, start) });
      }
      ctx.db.update(schema.users).set({
        pendingParkCash: pending,
        incomeSettledAt: start,
      }).where(eq(schema.users.discordId, id)).run();
    }
    const result = change(now);
    for (const { id, productive } of cappedWithoutCash) {
      const updated = toClockDinos(ctx, id);
      const start = settlementTime(updated, now);
      const capReopened = incomeCapAt(updated.user, updated.lots) > start;
      if ((!productive || capReopened) && earningNow(updated, start)) {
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
      const start = settlementTime(park, now);
      ctx.db.update(schema.users).set({
        lastCollectAt: now, incomeWindowStart: start > now ? start : null, incomeSettledAt: start,
        pendingParkCash: Math.max(0, pending - amount),
      }).where(eq(schema.users.discordId, userId)).run();
      const award = { ...ctx, now: () => now };
      // Keep both lifetime counters, but leave the daily point and keeper
      // activity available for a paying collection after the clock recovers.
      if (newerQuestDay(award, userId, now)) {
        track(award, userId, 'income_collected', amount, 'lifetime-only');
        track(award, userId, 'income_collections', 1, 'lifetime-only');
      } else {
        track(award, userId, 'income_collected', amount);
        recordDailyAction(award, userId, 'income_collections', now);
      }
    }
    return { amount };
  }, { behavior: 'immediate' });
}
