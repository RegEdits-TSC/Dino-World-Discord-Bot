import { describe, expect, it } from 'vitest';
import { MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import { fakeCommand, makeCtx } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { tradingModule } from '../src/modules/trading/index.js';
import { animals, listedFood, setAvailability } from '../src/modules/trading/listings.js';
import { acceptTrade, createTrade } from '../src/modules/trading/service.js';
import { TRADE_EXPIRY_MS, TRADE_MIN_RATING } from '../src/data/trade.js';

const empty = { dinoIds: [], eggIds: [], cash: 0, foods: {} };
function parks() {
  const ctx = makeCtx();
  for (const owner of ['a', 'b']) getOrCreateUser(ctx, owner, owner);
  ctx.db.update(schema.users).set({ parkRating: TRADE_MIN_RATING }).run();
  const egg = ctx.db.insert(schema.eggs).values({ userId: 'b', rarity: 'rare', source: 'shop', obtainedAt: 0 }).returning().get();
  return { ctx, egg, request: { ...empty, eggIds: [egg.id] }, item: `egg:${egg.id}` };
}

describe('trade availability', () => {
  it('keeps owner controls private and applies the same opt-in in either server', async () => {
    const { ctx, egg, request, item } = parks();
    const command = tradingModule.commands[0];
    const manage = async (user: string, amount: number, guild: string) => {
      const i = fakeCommand({ name: 'trade', sub: 'availability', user, guild, options: { item, amount } });
      await command.execute(ctx, i.asChatInput());
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    };
    const propose = () => createTrade(ctx, 'a', 'b', empty, request);
    expect(propose).toThrow('A requested item or quantity is unavailable for trade.');
    await manage('a', 1, 'one');
    expect(animals(ctx, 'b', 'egg', 'want')).toEqual([]);
    await manage('b', 1, 'one');
    expect(animals(ctx, 'b', 'egg', 'want').map(x => x.id)).toEqual([egg.id]);
    const incoming = fakeCommand({ name: 'trade', sub: 'offer', user: 'a', guild: 'two',
      options: { user: 'b', 'want-eggs': String(egg.id) } });
    await command.execute(ctx, incoming.asChatInput());
    const t = ctx.db.select().from(schema.trades).get()!;
    await manage('b', 0, 'two');
    expect(propose).toThrow('A requested item or quantity is unavailable for trade.');
    expect(acceptTrade(ctx, 'b', t.id).status).toBe('accepted');
    expect(ctx.db.select().from(schema.eggs).get()).toMatchObject({ userId: 'a', tradeListed: false });
  });

  it('keeps the original deadline and allows withdrawal while the item is locked', () => {
    const { ctx, request, item } = parks();
    setAvailability(ctx, 'b', item, 1);
    const t = createTrade(ctx, 'a', 'b', empty, request);
    createTrade(ctx, 'b', 'a', request, empty);
    expect(animals(ctx, 'b', 'egg', 'want')).toEqual([]);
    expect(() => createTrade(ctx, 'a', 'b', empty, request)).toThrow(/unavailable/);
    setAvailability(ctx, 'b', item, 0);
    expect(() => acceptTrade(ctx, 'b', t.id)).toThrow(/pending trade/);
    ctx.setNow(t.createdAt + TRADE_EXPIRY_MS);
    expect(() => acceptTrade(ctx, 'b', t.id)).toThrow(/expired/);
  });

  it('forgets the old owner’s listing when a listed animal changes hands', () => {
    const { ctx, request, item } = parks();
    setAvailability(ctx, 'b', item, 1);
    const t = createTrade(ctx, 'a', 'b', empty, request);
    acceptTrade(ctx, 'b', t.id);
    expect(animals(ctx, 'a', 'egg', 'want')).toEqual([]);
  });

  it('only advertises selected units, even after buying, consuming and swapping the same food', () => {
    const { ctx } = parks();
    const side = (qty: number) => ({ ...empty, foods: { fish: qty } });
    setAvailability(ctx, 'b', 'food:fish', 5);
    expect(() => createTrade(ctx, 'a', 'b', empty, side(6))).toThrow(/unavailable/);
    expect(() => setAvailability(ctx, 'b', 'food:fish', 11)).toThrow(/hold/);
    ctx.economy.apply('b', { foods: { fish: -8 } }, 'feed', 0);
    ctx.economy.apply('b', { foods: { fish: 8 } }, 'buy', 0);
    expect(listedFood(ctx, 'b')).toEqual({ fish: 2 });
    const trade = createTrade(ctx, 'a', 'b', side(2), side(2));
    acceptTrade(ctx, 'b', trade.id);
    expect(listedFood(ctx, 'b')).toEqual({});
    expect(ctx.economy.getFoodInventory('b').fish).toBe(10);
  });

  it('requires current availability on acceptance of a legacy request with no listing', () => {
    const { ctx, egg, request } = parks();
    const trade = ctx.db.insert(schema.trades).values({ fromUser: 'a', toUser: 'b', createdAt: ctx.now(), offer: empty, request }).returning().get();
    ctx.db.delete(schema.eggs).where(eq(schema.eggs.id, egg.id)).run();
    expect(() => acceptTrade(ctx, 'b', trade.id)).toThrow(`You do not own egg #${egg.id}.`);
    expect(ctx.db.select().from(schema.trades).get()?.status).toBe('pending');
  });
});
