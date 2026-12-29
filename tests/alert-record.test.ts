import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { makeCtx } from './harness.js';
import { schema, createDb } from '../src/core/db/index.js';
import {
  alreadySent, reserveCareDm, finishCareDm, pruneAlertRecords, type AlertKind,
  ESCAPE_TIERS, CARE_RETRY_DELAY_MS, ALERT_RECORD_TTL_MS, ALERT_INSTANT_EPSILON_MS,
} from '../src/modules/park/alert-record.js';

function recordSent(ctx: ReturnType<typeof makeCtx>, userId: string, kind: AlertKind, refId: number, tier: string, firedForMs: number) {
  const reserved = reserveCareDm(ctx, userId, [{ kind, refId, tier, firedForMs }], ctx.now())!;
  finishCareDm(ctx, userId, reserved, ctx.now(), 'delivered');
}

const seed = (ctx: ReturnType<typeof makeCtx>) =>
  ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();

describe('alert record', () => {
  it.each([true, false])('keeps a genuine heads-up after a muted last call (prior send: %s)', prior => {
    const ctx = makeCtx(); seed(ctx);
    const instant = 80_000_000;
    if (prior) recordSent(ctx, 'u1', 'escape', 1, 'heads_up', instant);
    const keys = reserveCareDm(ctx, 'u1', [{ kind: 'escape', refId: 1, tier: 'last_call', firedForMs: instant }], 0)!;
    finishCareDm(ctx, 'u1', keys, 0, 'muted');
    expect(alreadySent(ctx, 'u1', 'escape', 1, 'heads_up', instant + 30 * 60_000)).toBe(prior);
  });

  it('a delayed last-call completion preserves a newer heads-up for a different escape instant', () => {
    const ctx = makeCtx(); seed(ctx);
    const first = 80_000_000;
    const later = first + ALERT_INSTANT_EPSILON_MS + 1;
    const keys = reserveCareDm(ctx, 'u1', [{ kind: 'escape', refId: 1, tier: 'last_call', firedForMs: first }], 0)!;
    ctx.setNow(1000);
    recordSent(ctx, 'u1', 'escape', 1, 'heads_up', later);
    finishCareDm(ctx, 'u1', keys, 0, 'delivered');
    expect(alreadySent(ctx, 'u1', 'escape', 1, 'heads_up', later)).toBe(true);
    const row = ctx.db.select().from(schema.alertsSent).where(eq(schema.alertsSent.tier, 'heads_up')).get();
    expect(row).toMatchObject({ firedForMs: later, deliveryState: 'delivered', sentAt: 1000 });
  });

  it('retains a failed heads-up’s original retry deadline when a later last call is muted', () => {
    const ctx = makeCtx(); seed(ctx);
    const key = { kind: 'escape' as const, refId: 1, tier: 'heads_up', firedForMs: 80_000_000 };
    const headsUp = reserveCareDm(ctx, 'u1', [key], 0)!;
    finishCareDm(ctx, 'u1', headsUp, 0, 'retryable');
    ctx.setNow(1000);
    const last = reserveCareDm(ctx, 'u1', [{ ...key, tier: 'last_call' }], ctx.now())!;
    finishCareDm(ctx, 'u1', last, ctx.now(), 'muted');
    expect(reserveCareDm(ctx, 'u1', [key], CARE_RETRY_DELAY_MS - 1)).toBeNull();
    expect(reserveCareDm(ctx, 'u1', [key], CARE_RETRY_DELAY_MS)?.[0]?.attempts).toBe(2);
  });

  it('suppresses a heads-up within tolerance of the most recent last call', () => {
    const ctx = makeCtx(); seed(ctx);
    const instant = 80_000_000;
    const shift = 90 * 60_000;
    recordSent(ctx, 'u1', 'escape', 7, 'heads_up', instant);
    recordSent(ctx, 'u1', 'escape', 7, 'last_call', instant + shift);
    expect(alreadySent(ctx, 'u1', 'escape', 7, 'heads_up', instant + 2 * shift)).toBe(true);
    expect(alreadySent(ctx, 'u1', 'escape', 7, 'heads_up', instant + 3 * shift)).toBe(false);
  });

  it.each([true, false])('keeps the original retry delay when a shifted last call is uncertain (urgent first: %s)', urgentFirst => {
    const hour = 3_600_000;
    const ctx = makeCtx({ nowMs: 11 * hour }); seed(ctx);
    try {
      const key = { kind: 'escape' as const, refId: 7, tier: 'heads_up', firedForMs: 14 * hour };
      const early = reserveCareDm(ctx, 'u1', [key], ctx.now())!;
      ctx.setNow(11.5 * hour);
      const urgent = reserveCareDm(ctx, 'u1', [{ ...key, tier: 'last_call', firedForMs: 12.5 * hour }], ctx.now())!;
      const failed = () => finishCareDm(ctx, 'u1', early, 11 * hour, 'retryable');
      const unknown = () => finishCareDm(ctx, 'u1', urgent, 11.5 * hour, 'uncertain');
      for (const finish of urgentFirst ? [unknown, failed] : [failed, unknown]) finish();
      const later = { ...key, firedForMs: 15 * hour };
      expect(reserveCareDm(ctx, 'u1', [later], ctx.now())).toBeNull();
      expect(reserveCareDm(ctx, 'u1', [key], ctx.now() + CARE_RETRY_DELAY_MS)).toBeNull();
      expect(reserveCareDm(ctx, 'u1', [later], ctx.now() + CARE_RETRY_DELAY_MS)?.[0].attempts).toBe(2);
      expect(ctx.db.select().from(schema.alertsSent).where(eq(schema.alertsSent.tier, 'last_call')).get()?.deliveryState)
        .toBe('uncertain');
    } finally { ctx.db.$client.close(); }
  });

  it.each([true, false])('keeps a heads-up retry across another uncertain last call (early receipt: %s)', earlyReceipt => {
    const hour = 3_600_000;
    const ctx = makeCtx({ nowMs: 11 * hour }); seed(ctx);
    try {
      const key = { kind: 'escape' as const, refId: 7, tier: 'heads_up', firedForMs: 14 * hour };
      const urgent = { ...key, tier: 'last_call', firedForMs: 12.5 * hour };
      const first = reserveCareDm(ctx, 'u1', [key], ctx.now())!;
      ctx.setNow(11.5 * hour);
      const call = reserveCareDm(ctx, 'u1', [urgent], ctx.now())!;
      finishCareDm(ctx, 'u1', call, ctx.now(), 'retryable');
      ctx.setNow(ctx.now() + CARE_RETRY_DELAY_MS);
      const failed = () => finishCareDm(ctx, 'u1', first, 11 * hour, 'retryable');
      if (earlyReceipt) failed();
      const retry = reserveCareDm(ctx, 'u1', [urgent], ctx.now())!;
      expect(retry[0].attempts).toBe(2);
      if (!earlyReceipt) failed();
      finishCareDm(ctx, 'u1', retry, ctx.now(), 'uncertain');
      const later = { ...key, firedForMs: 15 * hour };
      expect(reserveCareDm(ctx, 'u1', [later], ctx.now())).toBeNull();
      expect(reserveCareDm(ctx, 'u1', [later], ctx.now() + CARE_RETRY_DELAY_MS)?.[0].attempts).toBe(2);
    } finally { ctx.db.$client.close(); }
  });

  it.each([true, false])('anchors a covered heads-up to the shifted last call (urgent first: %s)', urgentFirst => {
    const hour = 3_600_000;
    const ctx = makeCtx({ nowMs: 11 * hour }); seed(ctx);
    try {
      const key = { kind: 'escape' as const, refId: 7, tier: 'heads_up', firedForMs: 14 * hour };
      const early = reserveCareDm(ctx, 'u1', [key], ctx.now())!;
      ctx.setNow(11.5 * hour);
      const urgent = reserveCareDm(ctx, 'u1', [{ ...key, tier: 'last_call', firedForMs: 12.5 * hour }], ctx.now())!;
      const failed = () => finishCareDm(ctx, 'u1', early, 11 * hour, 'retryable');
      const delivered = () => finishCareDm(ctx, 'u1', urgent, 11.5 * hour, 'delivered');
      for (const finish of urgentFirst ? [delivered, failed] : [failed, delivered]) finish();
      expect(alreadySent(ctx, 'u1', 'escape', 7, 'heads_up', 14 * hour)).toBe(true);
      expect(alreadySent(ctx, 'u1', 'escape', 7, 'heads_up', 15 * hour)).toBe(false);
    } finally { ctx.db.$client.close(); }
  });

  it('records a delayed heads-up acknowledgement after another worker delivered the last call', () => {
    const ctx = makeCtx(); seed(ctx);
    const key = { kind: 'escape' as const, refId: 7, tier: 'heads_up', firedForMs: 3_660_000 };
    try {
      const first = reserveCareDm(ctx, 'u1', [key], 0)!;
      ctx.setNow(90_000);
      recordSent(ctx, 'u1', 'escape', 7, 'last_call', key.firedForMs);
      ctx.setNow(95_000);
      finishCareDm(ctx, 'u1', first, 0, 'delivered');
      const rows = ctx.db.select().from(schema.alertsSent).all();
      expect(rows.map(r => [r.tier, r.deliveryState, r.sentAt]).sort()).toEqual([
        ['heads_up', 'delivered', 95_000], ['last_call', 'delivered', 90_000],
      ]);
      expect(reserveCareDm(ctx, 'u1', [key], ctx.now())).toBeNull();
    } finally { ctx.db.$client.close(); }
  });

  it('keeps a higher tier authoritative if the earlier DM setup fails late', () => {
    const ctx = makeCtx(); seed(ctx);
    const headsUp = { kind: 'escape' as const, refId: 7, tier: 'heads_up', firedForMs: 80_000_000 };
    const first = reserveCareDm(ctx, 'u1', [headsUp], ctx.now())!;
    ctx.setNow(1_000_000);
    const lastCall = reserveCareDm(ctx, 'u1', [{ ...headsUp, tier: 'last_call' }], ctx.now())!;
    finishCareDm(ctx, 'u1', lastCall, ctx.now(), 'delivered');
    finishCareDm(ctx, 'u1', first, 0, 'retryable');
    ctx.setNow(2_000_000);
    expect(reserveCareDm(ctx, 'u1', [headsUp], ctx.now())).toBeNull();
    expect(ctx.db.select().from(schema.alertsSent).all().map(r => [r.tier, r.deliveryState]).sort())
      .toEqual([['heads_up', 'covered'], ['last_call', 'delivered']]);
  });

  it('uses the same eligibility timestamp for selection and reservation, with backoff from the confirmed failure', () => {
    const ctx = makeCtx(); seed(ctx);
    const old = { kind: 'income_cap' as const, refId: 0, tier: '', firedForMs: 10 };
    const fresh = { kind: 'escape' as const, refId: 7, tier: 'last_call', firedForMs: 99 };
    const attempted = reserveCareDm(ctx, 'u1', [old], 0)!;
    ctx.setNow(20 * 60_000);
    finishCareDm(ctx, 'u1', attempted, 0, 'retryable');
    const selectionTime = ctx.now() + 15 * 60_000 - 1;
    ctx.setNow(selectionTime + 1);
    expect(alreadySent(ctx, 'u1', old.kind, old.refId, old.tier, old.firedForMs, selectionTime)).toBe(true);
    expect(reserveCareDm(ctx, 'u1', [fresh], selectionTime)).toHaveLength(1);
    expect(reserveCareDm(ctx, 'u1', [old], ctx.now())?.[0].attempts).toBe(2);
  });

  it('keeps an interrupted attempt uncertain after restart and ignores a late result for an older instant', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-care-'));
    const path = join(dir, 'test.db');
    let ctx = makeCtx({ db: createDb(path) });
    try {
      seed(ctx);
      const key = { kind: 'escape' as const, refId: 7, tier: 'heads_up', firedForMs: 5000 };
      const old = reserveCareDm(ctx, 'u1', [key], 0)!;
      expect(old).toHaveLength(1);
      ctx.db.$client.close();
      ctx = makeCtx({ db: createDb(path), nowMs: 86_400_000 });
      expect(reserveCareDm(ctx, 'u1', [key], ctx.now())).toBeNull();
      const moved = { ...key, firedForMs: key.firedForMs + 86_400_000 };
      const fresh = reserveCareDm(ctx, 'u1', [moved], ctx.now())!;
      expect(fresh).toHaveLength(1);
      finishCareDm(ctx, 'u1', old, 0, 'retryable');
      expect(ctx.db.select().from(schema.alertsSent).get()).toMatchObject({ firedForMs: moved.firedForMs, deliveryState: 'uncertain', attempts: 1 });
      finishCareDm(ctx, 'u1', fresh, ctx.now(), 'delivered');
      expect(ctx.db.select().from(schema.alertsSent).get()?.deliveryState).toBe('delivered');
    } finally {
      if (ctx.db.$client.open) ctx.db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('reports not-sent for an unseen key and sent after recording it', () => {
    const ctx = makeCtx(); seed(ctx);
    expect(alreadySent(ctx, 'u1', 'escape', 7, 'heads_up', 5000)).toBe(false);
    recordSent(ctx, 'u1', 'escape', 7, 'heads_up', 5000);
    expect(alreadySent(ctx, 'u1', 'escape', 7, 'heads_up', 5000)).toBe(true);
  });

  it('reports not-sent when the instant moved beyond the tolerance, so a changed escapeAt re-alerts once', () => {
    // The whole point of storing firedForMs rather than a bare boolean: feeding moves
    // the escape instant, and a dino still inside its window deserves one fresh warning.
    // The move must clear ALERT_INSTANT_EPSILON_MS (2h) — this pins a 3h move, not the
    // sub-tolerance moves ALERT_INSTANT_EPSILON_MS exists to absorb (see the dedicated
    // epsilon test below).
    const ctx = makeCtx(); seed(ctx);
    recordSent(ctx, 'u1', 'escape', 7, 'heads_up', 5000);
    expect(alreadySent(ctx, 'u1', 'escape', 7, 'heads_up', 5000 + 3 * 3_600_000)).toBe(false);
  });

  it('treats an instant within the epsilon as already warned, in both directions', () => {
    // Enrichment moves an escape instant by only 34-65 minutes (one or two rungs) — well
    // inside this tolerance — while a real re-alert-worthy move (feeding, an income-cap
    // shift) clears it. See ALERT_INSTANT_EPSILON_MS's own comment for the reasoning.
    const ctx = makeCtx(); seed(ctx);
    const base = 100 * 3_600_000;
    recordSent(ctx, 'u1', 'escape', 1, 'heads_up', base);
    expect(alreadySent(ctx, 'u1', 'escape', 1, 'heads_up', base)).toBe(true);
    expect(alreadySent(ctx, 'u1', 'escape', 1, 'heads_up', base + 3_600_000)).toBe(true);
    expect(alreadySent(ctx, 'u1', 'escape', 1, 'heads_up', base - 3_600_000)).toBe(true);
    // Exact boundary, inclusive.
    expect(alreadySent(ctx, 'u1', 'escape', 1, 'heads_up', base + ALERT_INSTANT_EPSILON_MS)).toBe(true);
    expect(alreadySent(ctx, 'u1', 'escape', 1, 'heads_up', base + ALERT_INSTANT_EPSILON_MS + 1)).toBe(false);
  });

  it('recordSent overwrites rather than throwing on the composite primary key', () => {
    const ctx = makeCtx(); seed(ctx);
    recordSent(ctx, 'u1', 'escape', 7, 'heads_up', 5000);
    expect(() => recordSent(ctx, 'u1', 'escape', 7, 'heads_up', 9_000_000)).not.toThrow();
    const rows = ctx.db.select().from(schema.alertsSent).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].firedForMs).toBe(9_000_000);
  });

  it('tier collapse: firing last_call also marks heads_up for the same instant', () => {
    // A dino that first becomes observable already inside 1h fires last_call now. Without
    // collapse, the wider heads_up window is still satisfied next sweep and its key is
    // still free, so the player gets a second, less urgent warning after the urgent one.
    const ctx = makeCtx(); seed(ctx);
    recordSent(ctx, 'u1', 'escape', 7, 'last_call', 5000);
    expect(alreadySent(ctx, 'u1', 'escape', 7, 'last_call', 5000)).toBe(true);
    expect(alreadySent(ctx, 'u1', 'escape', 7, 'heads_up', 5000)).toBe(true);
  });

  it('tier collapse never runs backwards: firing heads_up leaves last_call free', () => {
    const ctx = makeCtx(); seed(ctx);
    recordSent(ctx, 'u1', 'escape', 7, 'heads_up', 5000);
    expect(alreadySent(ctx, 'u1', 'escape', 7, 'heads_up', 5000)).toBe(true);
    expect(alreadySent(ctx, 'u1', 'escape', 7, 'last_call', 5000)).toBe(false);
  });

  it('ESCAPE_TIERS is ordered most urgent first', () => {
    // alert-detect picks the FIRST matching tier; a reordered list would classify every
    // dino as heads_up and the last call would never fire.
    expect(ESCAPE_TIERS.map((t) => t.tier)).toEqual(['last_call', 'heads_up']);
    expect(ESCAPE_TIERS[0].leadMs).toBeLessThan(ESCAPE_TIERS[1].leadMs);
  });

  it('prune deletes records older than the TTL and keeps newer ones', () => {
    const ctx = makeCtx({ nowMs: 10 * ALERT_RECORD_TTL_MS }); seed(ctx);
    ctx.db.insert(schema.alertsSent).values([
      { userId: 'u1', kind: 'escape', refId: 1, tier: 'heads_up', firedForMs: 0, sentAt: 0 },
      { userId: 'u1', kind: 'escape', refId: 2, tier: 'heads_up', firedForMs: 0, sentAt: ctx.now() },
    ]).run();
    pruneAlertRecords(ctx);
    const left = ctx.db.select().from(schema.alertsSent).all();
    expect(left.map((r) => r.refId)).toEqual([2]);
  });

  // S4 finding: incomeCapAlertFor's pending is FROZEN the moment the cap is reached
  // (accruedIncome clamps the window at capAt), so an idle park's capAt never moves —
  // unlike escape, where escapeAt > now already excludes a pruned row from re-firing.
  // A player who is capped and never plays again would, pre-fix, get the identical
  // income-cap DM every ALERT_RECORD_TTL_MS forever: the prune deletes the record at
  // T+30d, and the next sweep's alreadySent finds nothing even though incomeCapAlertFor
  // still returns the exact same {capAt, pending} it always has.
  it('never prunes an income_cap record — its instant is frozen while idle and would re-fire forever', () => {
    const ctx = makeCtx(); seed(ctx);
    const capAt = 8 * 3_600_000;   // a Visitor Center L1 park, capped 8h after collect
    recordSent(ctx, 'u1', 'income_cap', 0, '', capAt);
    ctx.setNow(ALERT_RECORD_TTL_MS + 1);   // 30 days later, park never touched again
    pruneAlertRecords(ctx);
    expect(alreadySent(ctx, 'u1', 'income_cap', 0, '', capAt)).toBe(true);
  });

  it('still prunes escape and season_end records past the TTL', () => {
    const ctx = makeCtx(); seed(ctx);
    recordSent(ctx, 'u1', 'escape', 7, 'heads_up', 5000);
    recordSent(ctx, 'u1', 'season_end', 0, '', 5000);
    ctx.setNow(ALERT_RECORD_TTL_MS + 1);
    pruneAlertRecords(ctx);
    expect(ctx.db.select().from(schema.alertsSent).all()).toEqual([]);
  });
});
