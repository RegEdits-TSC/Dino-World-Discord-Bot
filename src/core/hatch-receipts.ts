import { and, asc, desc, eq, gt, lt, lte } from 'drizzle-orm';
import { DAY_MS } from './clock.js';
import type { Ctx } from './context.js';
import { schema } from './db/index.js';

const records = schema.hatchReceipts;
const TTL = 30 * DAY_MS;
const sources = new Set<string>(schema.eggs.source.enumValues!);

// Called in the same transaction that consumes the egg. The record belongs
// to the hatcher even if the resulting animal is later sold or transferred.
export function recordHatch(ctx: Ctx, egg: typeof schema.eggs.$inferSelect, dino: typeof schema.dinos.$inferSelect) {
  ctx.db.insert(records).values({
    userId: dino.userId, eggId: egg.id, dinoId: dino.id, speciesId: dino.speciesId,
    source: sources.has(egg.source) ? egg.source : 'unknown', viaTrade: dino.viaTrade, hatchedAt: dino.hatchedAt,
  }).run();
}

export function pruneHatchReceipts(ctx: Ctx) {
  ctx.db.delete(records).where(lte(records.hatchedAt, ctx.now() - TTL)).run();
}

function visible(ctx: Ctx, userId: string) {
  return and(eq(records.userId, userId), gt(records.hatchedAt, ctx.now() - TTL));
}

export function latestHatchId(ctx: Ctx, userId: string) {
  return ctx.db.select({ id: records.id }).from(records).where(visible(ctx, userId))
    .orderBy(desc(records.id)).get()?.id;
}

// An old button must never fall through to the latest hatch. Keep all three
// lookups on one cutoff and one SQLite snapshot, even during cleanup.
export function hatchPage(ctx: Ctx, userId: string, id: number) {
  return ctx.db.transaction(() => {
    const scope = visible(ctx, userId);
    const receipt = ctx.db.select().from(records).where(and(scope, eq(records.id, id))).get();
    if (!receipt) return;
    const neighbor = (older: boolean) => ctx.db.select({ id: records.id }).from(records)
      .where(and(scope, (older ? lt : gt)(records.id, id)))
      .orderBy((older ? desc : asc)(records.id)).get()?.id;
    return { receipt, newer: neighbor(false), older: neighbor(true) };
  });
}
