import { and, eq } from 'drizzle-orm';
import type { Ctx } from '../src/core/context.js';
import { schema } from '../src/core/db/index.js';

// Five L4 paddocks with 18 decorations and one stored Mythic yield exactly
// 4.00 stars without feeding, cash, new quest actions or an income stream.
// The 3.99 boundary uses four paddocks and one additional stored Legendary.
export function seedTradePark(ctx: Ctx, userId: string, below = false): void {
  const name = 'Trade fixture';
  const { lots, dinos } = schema;
  if (ctx.db.select().from(lots).where(and(eq(lots.userId, userId), eq(lots.name, name))).get()) return;
  const counts = below ? [5, 5, 5, 3] : [5, 5, 5, 3, 0];
  ctx.db.insert(lots).values(counts.map((count, i) => ({
    userId, type: 'paddock' as const, kind: 'herbivore_paddock', level: 4,
    name: i ? name + i : name,
    decor: ['fern', 'palm_tree', 'boulder', 'grass_tuft', 'ice_block'].slice(0, count),
  }))).run();
  for (const speciesId of below ? ['indominus', 'tyrannosaurus'] : ['indominus']) {
    ctx.db.insert(dinos).values({ userId, speciesId, hunger: 100, lastFedAt: ctx.now(), hatchedAt: ctx.now() }).run();
  }
}

export function seedTradeParks(ctx: Ctx): void {
  for (const { id } of ctx.db.select({ id: schema.users.discordId }).from(schema.users).all()) {
    seedTradePark(ctx, id);
  }
}
