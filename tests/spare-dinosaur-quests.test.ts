import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { makeCtx } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { DAY_MS } from '../src/core/clock.js';
import { rollDailyQuests } from '../src/modules/daily/service.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { hasSpareDinosaurs } from '../src/modules/shop/sale-eligibility.js';

function setup() {
  const ctx = makeCtx({ nowMs: 0 });
  ctx.config.modules.shop = true;
  getOrCreateUser(ctx, 'u', 'Park');
  getOrCreateUser(ctx, 'peer', 'Peer');
  const add = (speciesId: string, userId = 'u') => ctx.db.insert(schema.dinos).values({
    userId, speciesId, lastFedAt: 0, hatchedAt: 0,
  }).returning().get().id;
  return { ctx, add, eligible: () => hasSpareDinosaurs(ctx, 'u', 2) };
}

describe('daily sale quest eligibility', () => {
  it('reserves one of each owned species, even across different groups of duplicates', () => {
    const { add, eligible } = setup();
    add('triceratops'); add('velociraptor');
    add('triceratops', 'peer'); add('velociraptor', 'peer');
    expect(eligible()).toBe(false);
    add('triceratops');
    expect(eligible()).toBe(false);
    add('velociraptor');
    expect(eligible()).toBe(true);
  });

  it('excludes Mythics and both kinds of escrow while allowing a locked copy to be kept', () => {
    const { ctx, add, eligible } = setup();
    for (let i = 0; i < 3; i++) add('indominus');
    expect(eligible()).toBe(false);
    const a = add('triceratops'), b = add('triceratops'), c = add('triceratops');
    const empty = { dinoIds: [] as number[], eggIds: [], cash: 0, foods: {} };
    ctx.db.insert(schema.trades).values({ fromUser: 'u', toUser: 'peer',
      offer: { ...empty, dinoIds: [a] }, request: empty, createdAt: 0 }).run();
    expect(eligible()).toBe(true); // b and c can be sold while a stays
    ctx.db.update(schema.trades).set({ offer: { ...empty, dinoIds: [a,b] } }).run();
    expect(eligible()).toBe(false);
    ctx.db.update(schema.trades).set({ offer: { ...empty, dinoIds: [a] } }).run();
    expect(eligible()).toBe(true);
    ctx.db.insert(schema.breedings).values({ userId: 'u', parentA: b, parentB: c, rarity: 'common', startedAt: 0, readyAt: 1 }).run();
    expect(eligible()).toBe(false);
    ctx.db.update(schema.breedings).set({ claimedAt: 1 }).run();
    expect(eligible()).toBe(true);
  });

  it('gates newly rolled boards and leaves an issued board intact after the roster changes', () => {
    const { ctx, add } = setup();
    const board = () => ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, 'u')).all();
    for (let i = 0; i < 3; i++) add('triceratops');
    ctx.config.modules.shop = false;
    for (let i = 0; i < 16; i++) {
      ctx.setNow(i * DAY_MS); rollDailyQuests(ctx, 'u');
      expect(board().map(q => q.questId)).not.toContain('sell_2');
    }
    ctx.config.modules.shop = true;
    for (let i = 16; i < 64; i++) {
      ctx.setNow(i * DAY_MS); rollDailyQuests(ctx, 'u');
      if (board().some(q => q.questId === 'sell_2')) break;
    }
    const issued = board();
    expect(issued.map(q => q.questId)).toContain('sell_2');
    ctx.db.delete(schema.dinos).run();
    rollDailyQuests(ctx, 'u');
    expect(board()).toEqual(issued);
    ctx.setNow(ctx.now() + DAY_MS); rollDailyQuests(ctx, 'u');
    expect(board().map(q => q.questId)).not.toContain('sell_2');
  });
});
