import { seedTradePark, seedTradeParks } from './trade-park.js';
import { setAvailability } from '../src/modules/trading/listings.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { logger } from '../src/core/logger.js';
import { deliverNotification } from '../src/core/notify.js';
import { Client, MessageFlags, MessagePayload, type DMChannel, type EmbedBuilder } from 'discord.js';
import { adminReset } from '../src/modules/admin/service.js';
import { makeCtx, fakeButton, fakeCommand, replyText, testRegistry } from './harness.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { createTrade, acceptTrade, TradeError } from '../src/modules/trading/service.js';
import { declineTrade, cancelTrade, expireStale, listTrades } from '../src/modules/trading/service.js';
import { schema } from '../src/core/db/index.js';
import { locksFor } from '../src/core/locks.js';
import { eq } from 'drizzle-orm';
import { tradingModule } from '../src/modules/trading/index.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { rollDailyQuests, questProgress } from '../src/modules/daily/service.js';
import { DAY_MS } from '../src/core/clock.js';
import { SEASON_DAYS } from '../src/core/world.js';
import { routeInteraction } from '../src/core/router.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { renameDino } from '../src/modules/park/dinos.js';
import { featuredFor, setFeaturedDino } from '../src/modules/park/showcase.js';
import { TRADE_EXPIRY_MS, TRADE_MIN_RATING } from '../src/data/trade.js';
import { readStat, track } from '../src/core/stats.js';
import { rollSeason, seasonBadges, seasonView } from '../src/modules/daily/season.js';

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx();
  getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
  seedTradeParks(ctx);
});
const empty = { dinoIds: [] as number[], eggIds: [] as number[], cash: 0, foods: {} as Record<string, number> };
const addDino = (user: string, speciesId = 'triceratops', over: Record<string, unknown> = {}) =>
  ctx.db.insert(schema.dinos).values({ userId: user, speciesId, hunger: 100, lastFedAt: 0, hatchedAt: 0, ...over }).returning().get();

// Local seed idiom, reused (as its own copy — not a shared import) by
// tests/autocomplete-trading.test.ts: two users at 4★ so createTrade's rating
// gate passes, a tradeable dino owned by 'a', locked into a pending a->b trade.
function seedPendingTrade(c: ReturnType<typeof makeCtx>): { tradeId: number; dinoId: number } {
  getOrCreateUser(c, 'a', 'A'); getOrCreateUser(c, 'b', 'B');
  seedTradeParks(c);
  const d = c.db.insert(schema.dinos).values({
    userId: 'a', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0,
  }).returning().get();
  const t = createTrade(c, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty);
  return { tradeId: t.id, dinoId: d.id };
}

it('refuses empty offers before hooks, enrollment, expiry, rate limits or DM reservation', async () => {
  const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
  const before = changes();
  expect(() => createTrade(ctx, 'a', 'b', empty, empty)).toThrow('Give or request');
  const blanks: Record<string, string | number>[] = [{}, { 'give-cash': 0, 'want-eggs': ' , ' }];
  for (const user of ['a', 'new']) {
    for (const fields of blanks) {
      const i = fakeCommand({ name: 'trade', sub: 'offer', user, guild: 'g', options: { user: 'b', ...fields } });
      await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(replyText(i.replies[0])).toContain('Give or request');
      expect(changes()).toEqual(before);
    }
  }
  expect(ctx.notifications).toHaveLength(0);
  const gift = fakeCommand({ name: 'trade', sub: 'offer', user: 'a', guild: 'g', options: { user: 'b', 'give-cash': 1 } });
  await routeInteraction(ctx, testRegistry, gift.asInteraction(), dailyRouterHooks);
  expect(ctx.notifications).toHaveLength(1);
  expect(ctx.db.select().from(schema.trades).all()).toHaveLength(1);
  const request = fakeCommand({ name: 'trade', sub: 'offer', user: 'a', guild: 'g', options: { user: 'b', 'want-cash': 1 } });
  await routeInteraction(ctx, testRegistry, request.asInteraction(), dailyRouterHooks);
  expect(ctx.notifications).toHaveLength(1);
  expect(ctx.db.select().from(schema.trades).all()).toHaveLength(2);
});

it('rejects a transfer if an escape became due while the offer was open', () => {
  const hour = 3_600_000;
  ctx.setNow(38 * hour);
  const lot = ctx.db.insert(schema.lots).values({ userId: 'a', type: 'paddock',
    kind: 'herbivore_paddock', name: 'Paddock' }).returning().get();
  const d = addDino('a', 'triceratops', { lotId: lot.id });
  const t = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty);
  ctx.setNow(41 * hour);
  expect(() => acceptTrade(ctx, 'b', t.id)).toThrow('has escaped');
  expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, d.id)).get())
    .toMatchObject({ userId: 'a', lotId: lot.id });
});

it.each([true, false])('transfers the existing hunger clock (initially housed: %s)', housed => {
  const hour = 3_600_000;
  ctx.setNow(9 * hour);
  const lot = ctx.db.insert(schema.lots).values({ userId: 'a', type: 'paddock',
    kind: 'herbivore_paddock', name: 'Paddock' }).returning().get();
  const d = addDino('a', 'triceratops', housed ? { lotId: lot.id } : { storedHungerAgeMs: 4 * hour });
  const t = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty);
  ctx.setNow(10 * hour);
  acceptTrade(ctx, 'b', t.id);
  expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, d.id)).get())
    .toMatchObject({ userId: 'b', lotId: null, storedHungerAgeMs: (housed ? 10 : 4) * hour });
});

describe('createTrade', () => {
  it('locks the offered dinos and creates a pending trade', () => {
    ctx.db.update(schema.users).set({ cash: 10_000 }).where(eq(schema.users.discordId, 'b')).run();
    const d = addDino('a');
    const t = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, { ...empty, cash: 1_000 });
    expect(t.status).toBe('pending');
    expect(locksFor(ctx, 'a').dinos.get(d.id)).toEqual({ kind: 'trade', tradeId: t.id });
  });
  it('rejects a Mythic in the offer', () => {
    const m = addDino('a', 'indominus');
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [m.id] }, empty)).toThrow(TradeError);
  });
  it('rejects when the offerer is below 4★', () => {
    ctx.db.delete(schema.lots).where(eq(schema.lots.userId, 'a')).run();
    const d = addDino('a');
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty)).toThrow(TradeError);
  });
  it('rejects offering a dino you do not own', () => {
    const d = addDino('b');
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty)).toThrow(TradeError);
  });
  it('rejects an escaped dino in the offer', () => {
    const d = addDino('a', 'triceratops', { escapedAt: 1 });
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty)).toThrow(TradeError);
  });
  it('rejects more than 5 items per side', () => {
    const ids = [1, 2, 3, 4, 5, 6];
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, dinoIds: ids }, empty)).toThrow(TradeError);
  });
  it('rejects a 4th trade in 24h but allows the first 3 (daily cap)', () => {
    const mk = () => createTrade(ctx, 'a', 'b', { ...empty, cash: 1 }, empty);  // cheap valid offers; a has 500 cash
    mk(); mk(); mk();                                   // 3 allowed
    expect(() => mk()).toThrow(TradeError);             // 4th blocked
  });
  it('rejects self-trade', () => {
    const d = addDino('a');
    expect(() => createTrade(ctx, 'a', 'a', { ...empty, dinoIds: [d.id] }, empty)).toThrow(TradeError);
  });
  it('rejects offering a dino already locked in another pending trade', () => {
    const d = addDino('a');
    createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty);      // locks d
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty)).toThrow(TradeError);
  });
  it('rejects offering a dino held by an unclaimed breeding', () => {
    // The second lock reason: escrow is one map, so a Gene Lab parent is untradeable
    // on exactly the same code path as a trade-escrowed dino.
    const d = addDino('a');
    ctx.db.insert(schema.breedings).values({
      userId: 'a', parentA: d.id, parentB: d.id, rarity: 'common', startedAt: 0, readyAt: 100,
    }).run();
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty)).toThrow(TradeError);
    // ...and claiming it releases the parent.
    ctx.db.update(schema.breedings).set({ claimedAt: 200 }).run();
    expect(createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty).status).toBe('pending');
  });
  it('rejects offering more cash than you have', () => {
    // a has 500 by default
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, cash: 10_000 }, empty)).toThrow(TradeError);
  });
  it('rejects negative amounts', () => {
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, cash: -5 }, empty)).toThrow(TradeError);
  });
  it('checks the asking price at acceptance and preserves an unaffordable offer for retry', () => {
    const d = addDino('a');
    ctx.db.update(schema.users).set({ cash: 20 }).where(eq(schema.users.discordId, 'b')).run();
    const trade = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, { ...empty, cash: 21 });
    expect(() => acceptTrade(ctx, 'b', trade.id)).toThrow(/cash/);
    expect(listTrades(ctx, 'b').map(t => t.id)).toContain(trade.id);
    ctx.economy.apply('b', { cash: 1 }, 'seed', ctx.now());
    expect(acceptTrade(ctx, 'b', trade.id).status).toBe('accepted');
  });
  it('rejects a mythic EGG in the offer', () => {
    const egg = ctx.db.insert(schema.eggs).values({ userId: 'a', rarity: 'mythic', speciesId: 'indominus', source: 'shop', obtainedAt: 0 }).returning().get();
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, eggIds: [egg.id] }, empty)).toThrow(TradeError);
  });
  it('rejects an incubating egg in the offer (no hatch-timer/slot-cap bypass via trade)', () => {
    const egg = ctx.db.insert(schema.eggs).values({ userId: 'a', rarity: 'common', speciesId: 'triceratops', source: 'shop', obtainedAt: 0, incubationStartedAt: 1, hatchesAt: 999_999 }).returning().get();
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, eggIds: [egg.id] }, empty)).toThrow(TradeError);
  });
});

describe('nicknames at ownership transfer', () => {
  const read = (id: number) => ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, id)).get()!;
  const side = (id: number) => ({ ...empty, dinoIds: [id] });

  it('clears both names only on acceptance, preserving the animals and leaving previous transfers alone', () => {
    const a = addDino('a', 'triceratops', { nickname: 'Clover', traits: ['hardy'], battleXp: 145, hunger: 71 });
    const b = addDino('b', 'stegosaurus', { nickname: 'Pine', viaTrade: true, battleXp: 80 });
    const earlier = addDino('b', 'triceratops', { nickname: 'Pebble', viaTrade: true });
    setAvailability(ctx, 'b', 'dino:' + b.id, 1);
    const trade = createTrade(ctx, 'a', 'b', side(a.id), side(b.id));
    expect(read(a.id).nickname).toBe('Clover');
    expect(read(b.id).nickname).toBe('Pine');
    acceptTrade(ctx, 'b', trade.id);
    for (const [before, owner] of [[a, 'b'], [b, 'a']] as const) {
      expect(read(before.id)).toMatchObject({
        userId: owner, nickname: null, speciesId: before.speciesId, hatchedAt: before.hatchedAt,
        traits: before.traits, battleXp: before.battleXp, hunger: before.hunger,
        lotId: null, tradeListed: false, viaTrade: true,
      });
    }
    expect(read(earlier.id)).toEqual(earlier);
    renameDino(ctx, 'b', a.id, 'Meadow');
    expect(() => acceptTrade(ctx, 'b', trade.id)).toThrow(TradeError);
    expect(read(a.id).nickname).toBe('Meadow');
  });

  it('shows the species after a gift even when the giver deletes their park', () => {
    const dino = addDino('a', 'triceratops', { nickname: 'Test Fern',
      pendingAssignment: { token: 'warning', lotId: 2, from: null, kind: 'carnivore_paddock', expiresAt: 600_000 } });
    const trade = createTrade(ctx, 'a', 'b', side(dino.id), empty);
    acceptTrade(ctx, 'b', trade.id);
    expect(read(dino.id).pendingAssignment).toBeNull();
    setFeaturedDino(ctx, 'b', dino.id);
    const name = () => featuredFor(ctx, getOrCreateUser(ctx, 'b', 'B'))?.name;
    expect(name()).toBe('Triceratops');
    expect(resolveDeletion(ctx, 'a', beginDeletion(ctx, 'a')!, true)).toBe('deleted');
    expect(name()).toBe('Triceratops');
    renameDino(ctx, 'b', dino.id, 'Fern Junior');
    expect(name()).toBe('Fern Junior');
  });

  it('restores both nicknames if acceptance fails after both animals moved', () => {
    const a = addDino('a', 'triceratops', { nickname: 'Clover' });
    const b = addDino('b', 'stegosaurus', { nickname: 'Pine', tradeListed: true });
    const trade = createTrade(ctx, 'a', 'b', side(a.id), side(b.id));
    ctx.db.$client.exec(`CREATE TRIGGER fail_accept BEFORE UPDATE OF status ON trades
      WHEN NEW.status = 'accepted' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;`);
    expect(() => acceptTrade(ctx, 'b', trade.id)).toThrow('synthetic failure');
    expect(read(a.id)).toEqual(a);
    expect(read(b.id)).toEqual(b);
    expect(locksFor(ctx, 'a').dinos.has(a.id)).toBe(true);
  });

  it.each(['cancel', 'decline', 'expire'])('leaves the name intact on %s', action => {
    const dino = addDino('a', 'triceratops', { nickname: 'Clover' });
    const trade = createTrade(ctx, 'a', 'b', side(dino.id), empty);
    if (action === 'cancel') cancelTrade(ctx, 'a', trade.id);
    else if (action === 'decline') declineTrade(ctx, 'b', trade.id);
    else { ctx.setNow(trade.createdAt + TRADE_EXPIRY_MS); expireStale(ctx, 'a'); }
    expect(locksFor(ctx, 'a').dinos.has(dino.id)).toBe(false);
    expect(read(dino.id)).toEqual(dino);
  });
});

describe('acceptTrade', () => {
  it('swaps items + cash both ways, flags via_trade, unlocks, marks accepted', () => {
    ctx.db.update(schema.users).set({ cash: 5_000 }).where(eq(schema.users.discordId, 'b')).run();
    const da = addDino('a');                          // A gives this dino
    const t = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [da.id] }, { ...empty, cash: 1_000 });
    acceptTrade(ctx, 'b', t.id);
    const moved = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, da.id)).get()!;
    expect(moved.userId).toBe('b');
    expect(moved.viaTrade).toBe(true);
    expect(moved.lotId).toBeNull();
    expect(locksFor(ctx, 'a').dinos.size).toBe(0);   // trade no longer pending → escrow gone
    expect(locksFor(ctx, 'b').dinos.size).toBe(0);   // and the new owner inherits no lock
    const a = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'a')).get()!;
    expect(a.cash).toBe(500 + 1_000);                 // A received B's 1,000 (A started 500)
    expect(ctx.db.select().from(schema.trades).where(eq(schema.trades.id, t.id)).get()!.status).toBe('accepted');
  });
  it('fails (and rolls back) if the offerer no longer owns a listed dino at accept', () => {
    const da = addDino('a');
    const t = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [da.id] }, empty);
    ctx.db.delete(schema.dinos).where(eq(schema.dinos.id, da.id)).run();   // vanished after offer
    expect(() => acceptTrade(ctx, 'b', t.id)).toThrow(TradeError);
    expect(ctx.db.select().from(schema.trades).where(eq(schema.trades.id, t.id)).get()!.status).toBe('pending');
  });
  it('only the toUser can accept', () => {
    const da = addDino('a');
    const t = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [da.id] }, empty);
    expect(() => acceptTrade(ctx, 'a', t.id)).toThrow(TradeError);
  });
  it('refuses to transfer an offered dino that a breeding also holds', () => {
    // The accept-time lock waiver is scoped to THIS trade's own escrow, nothing wider. A Gene
    // Lab breeding started after the offer must still block the transfer, or the parents vanish
    // mid-flight — which src/core/db/schema.ts's `breedings` note relies on being impossible.
    const d = addDino('a');
    const t = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty);
    ctx.db.insert(schema.breedings).values({
      userId: 'a', parentA: d.id, parentB: d.id, rarity: 'common', startedAt: 0, readyAt: 100,
    }).run();
    expect(() => acceptTrade(ctx, 'b', t.id)).toThrow(TradeError);
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, d.id)).get()!.userId).toBe('a');
    // Failed verify leaves the offer open, so the sender can still /trade cancel.
    expect(ctx.db.select().from(schema.trades).where(eq(schema.trades.id, t.id)).get()!.status).toBe('pending');
  });
  it('cannot accept an already-resolved trade twice', () => {
    const da = addDino('a');
    const t = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [da.id] }, empty);
    acceptTrade(ctx, 'b', t.id);
    expect(() => acceptTrade(ctx, 'b', t.id)).toThrow(TradeError);   // status no longer pending
  });
  it('moves typed food both ways and nets to zero', () => {
    ctx.db.delete(schema.foodInventory).run();            // isolate from the starter pantry
    ctx.economy.apply('a', { foods: { fish: 10 } }, 'seed', 0);
    ctx.economy.apply('b', { foods: { ferns: 4 } }, 'seed', 0);
    setAvailability(ctx, 'b', 'food:ferns', 4);
    const t = createTrade(ctx, 'a', 'b', { ...empty, foods: { fish: 10 } }, { ...empty, foods: { ferns: 4 } });
    acceptTrade(ctx, 'b', t.id);
    expect(ctx.economy.getFoodInventory('a')).toEqual({ ferns: 4 });
    expect(ctx.economy.getFoodInventory('b')).toEqual({ fish: 10 });
  });
  it('rejects offering food you do not hold and counts food stacks toward the item cap', () => {
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, foods: { goat: 1 } }, empty)).toThrow(TradeError);  // a holds no goat
    const ids = [1, 2, 3, 4, 5];
    expect(() => createTrade(ctx, 'a', 'b', { ...empty, dinoIds: ids, foods: { goat: 1 } }, empty)).toThrow(TradeError);
  });

  it.each([false, true])('credits both sides across UTC and season rollover when sender checked in first: %s', checkedIn => {
    ctx.config.modules.daily = true;
    const boundary = SEASON_DAYS * DAY_MS;
    ctx.config.modules.trading = true;
    const players = ['park1', 'park2'] as const; // Both seeded day-30 boards offer trade_1.
    ctx.setNow(boundary - 1);
    for (const id of players) {
      getOrCreateUser(ctx, id, id);
      ctx.db.update(schema.users).set({ parkRating: TRADE_MIN_RATING, ratingHighWater: TRADE_MIN_RATING })
        .where(eq(schema.users.discordId, id)).run();
      seedTradePark(ctx, id);
      track(ctx, id, 'trades_completed', 2);
      rollSeason(ctx, id);
      rollDailyQuests(ctx, id);
    }
    const [sender, recipient] = players;
    const trade = createTrade(ctx, sender, recipient, { ...empty, cash: 1 }, empty);
    ctx.setNow(boundary);
    const checkIn = (id: string) => { rollDailyQuests(ctx, id); rollSeason(ctx, id); };
    checkIn(recipient);
    if (checkedIn) checkIn(sender);
    acceptTrade(ctx, recipient, trade.id);
    expect(() => acceptTrade(ctx, recipient, trade.id)).toThrow(TradeError);
    checkIn(sender);
    for (const id of players) {
      const quest = questProgress(ctx, id).find(q => q.row.questId === 'trade_1');
      expect(quest).toMatchObject({ progress: 1, complete: true, row: { baseline: 2 } });
      expect(seasonView(ctx, id)?.points).toBe(15);
    }
  });

  it.each(['empty', 'disabled', 'failed'])('skips new progression rows for a %s acceptance', mode => {
    ctx.config.modules.daily = mode !== 'disabled';
    // Only a pending offer from an earlier release can now be empty.
    const trade = mode === 'empty'
      ? ctx.db.insert(schema.trades).values({ fromUser: 'a', toUser: 'b', offer: empty, request: empty, createdAt: ctx.now() }).returning().get()
      : createTrade(ctx, 'a', 'b', { ...empty, cash: 1 }, empty);
    if (mode === 'failed') {
      ctx.db.$client.exec("CREATE TRIGGER fail_credit BEFORE INSERT ON user_stats BEGIN SELECT RAISE(ABORT, 'test rollback'); END;");
      expect(() => acceptTrade(ctx, 'b', trade.id)).toThrow();
      expect(listTrades(ctx, 'a').map(t => t.id)).toContain(trade.id);
    } else {
      expect(acceptTrade(ctx, 'b', trade.id).status).toBe('accepted');
    }
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
  });

  it('keeps the recipient capstone if their post-dispatch hook runs in the next season', async () => {
    ctx.config.modules.daily = true;
    ctx.setNow(SEASON_DAYS * DAY_MS - 1);
    rollSeason(ctx, 'b');
    track(ctx, 'b', 'battles_fought', 1000);
    track(ctx, 'b', 'expeditions_claimed', 50);
    track(ctx, 'b', 'eggs_hatched', 75);
    track(ctx, 'b', 'breedings_claimed', 12);
    const t = createTrade(ctx, 'a', 'b', { ...empty, cash: 1 }, empty);
    const acceptedAt = SEASON_DAYS * DAY_MS - 1;
    expect(seasonView(ctx, 'b')?.points).toBe(785);
    expect(seasonBadges(ctx, 'b').count).toBe(0);
    vi.spyOn(ctx, 'now').mockReturnValueOnce(acceptedAt).mockReturnValue(acceptedAt + 1);
    expect(acceptTrade(ctx, 'b', t.id).resolvedAt).toBe(acceptedAt);
    expect(ctx.db.select().from(schema.seasonProgress).where(eq(schema.seasonProgress.userId, 'b')).get())
      .toMatchObject({ badgeAt: acceptedAt, seasonIndex: 0 });
    const command = fakeCommand({ user: 'b', name: 'trade', sub: 'accept' }).asChatInput();
    await dailyRouterHooks.postDispatch!(ctx, command, { command: 'trade' });
    expect(seasonBadges(ctx, 'b')).toEqual({ count: 1, latest: 0 });
  });

  it('rolls paused season baselines and both lifetime counters back with a failed trade', () => {
    ctx.config.modules.daily = true;
    for (const owner of ['a', 'b']) rollSeason(ctx, owner);
    const before = ctx.db.select().from(schema.seasonProgress).all();
    const trade = createTrade(ctx, 'a', 'b', { ...empty, cash: 1 }, empty);
    ctx.config.modules.daily = false;
    ctx.db.$client.exec("CREATE TRIGGER fail_recipient_credit BEFORE INSERT ON user_stats WHEN NEW.user_id = 'b' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;");
    expect(() => acceptTrade(ctx, 'b', trade.id)).toThrow('synthetic failure');
    expect(ctx.db.select().from(schema.seasonProgress).all()).toEqual(before);
    expect(listTrades(ctx, 'a').map(t => t.id)).toContain(trade.id);
    for (const owner of ['a', 'b']) expect(readStat(ctx, owner, 'trades_completed')).toBe(0);
  });

  it.each([true, false])('credits both lifetime trade counts and respects the season pause (Daily enabled: %s)', daily => {
    ctx.config.modules.daily = true;
    for (const owner of ['a', 'b']) {
      rollSeason(ctx, owner);
      track(ctx, owner, 'battles_fought', 1000);
      track(ctx, owner, 'expeditions_claimed', 50);
      track(ctx, owner, 'eggs_hatched', 75);
      track(ctx, owner, 'breedings_claimed', 12);
      expect(seasonView(ctx, owner)?.points).toBe(785);
    }
    ctx.config.modules.daily = daily;
    const trade = createTrade(ctx, 'a', 'b', { ...empty, cash: 1 }, empty);
    acceptTrade(ctx, 'b', trade.id);
    // Only the recipient clicks Accept. The sender must receive the same treatment.
    for (const owner of ['a', 'b']) {
      expect(readStat(ctx, owner, 'trades_completed')).toBe(1);
      expect(seasonView(ctx, owner)?.points).toBe(daily ? 800 : 785);
      expect(seasonBadges(ctx, owner).count).toBe(daily ? 1 : 0);
    }
  });
});

describe('trade lifecycle', () => {
  it('gives outsiders the same private result for missing, open and closed trades', () => {
    const open = createTrade(ctx, 'a', 'b', { ...empty, cash: 1 }, empty);
    for (const action of [acceptTrade, declineTrade, cancelTrade]) {
      expect(() => action(ctx, 'other', open.id)).toThrow('No such trade.');
      expect(() => action(ctx, 'other', open.id + 100)).toThrow('No such trade.');
    }
    cancelTrade(ctx, 'a', open.id);
    for (const action of [acceptTrade, declineTrade, cancelTrade]) {
      expect(() => action(ctx, 'other', open.id)).toThrow('No such trade.');
    }
  });
  it('decline unlocks the offered items and marks declined', () => {
    const d = addDino('a');
    const t = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty);
    expect(locksFor(ctx, 'a').dinos.has(d.id)).toBe(true);
    declineTrade(ctx, 'b', t.id);
    expect(locksFor(ctx, 'a').dinos.has(d.id)).toBe(false);
    expect(ctx.db.select().from(schema.trades).where(eq(schema.trades.id, t.id)).get()!.status).toBe('declined');
  });
  it('only the sender can cancel, only the recipient can decline', () => {
    const d = addDino('a');
    const t = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty);
    expect(() => cancelTrade(ctx, 'b', t.id)).toThrow(TradeError);   // b is recipient, not sender
    expect(() => declineTrade(ctx, 'a', t.id)).toThrow(TradeError);  // a is sender, not recipient
    cancelTrade(ctx, 'a', t.id);                                     // sender cancels — ok
    expect(ctx.db.select().from(schema.trades).where(eq(schema.trades.id, t.id)).get()!.status).toBe('cancelled');
  });
  it('expireStale flips an overdue pending trade to expired — after escrow has already lapsed', () => {
    const d = addDino('a');
    const t = createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty);
    ctx.setNow(ctx.now() + 25 * 3_600_000);                          // 25h later
    // Escrow lapses on the clock, with no sweep: expireStale is display/history only now.
    expect(locksFor(ctx, 'a').dinos.has(d.id)).toBe(false);
    expect(ctx.db.select().from(schema.trades).where(eq(schema.trades.id, t.id)).get()!.status).toBe('pending');
    expireStale(ctx, 'a');
    expect(ctx.db.select().from(schema.trades).where(eq(schema.trades.id, t.id)).get()!.status).toBe('expired');
  });
  it('listTrades returns the user\'s pending trades', () => {
    const d = addDino('a');
    createTrade(ctx, 'a', 'b', { ...empty, dinoIds: [d.id] }, empty);
    expect(listTrades(ctx, 'a')).toHaveLength(1);
    expect(listTrades(ctx, 'b')).toHaveLength(1);
    expect(listTrades(ctx, 'c')).toHaveLength(0);
  });
});

describe('trading module', () => {
  it('rejects an offer to a nonplayer without opening a park or notifying them', async () => {
    const i = fakeCommand({ name: 'trade', sub: 'offer', user: 'a', guild: 'guild',
      options: { user: 'nonplayer', 'give-cash': 1 } });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    expect(replyText(i.replies[0])).toContain('That player needs a 4★ park rating');
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'nonplayer')).get()).toBeUndefined();
    expect(ctx.db.select().from(schema.foodInventory).where(eq(schema.foodInventory.userId, 'nonplayer')).all()).toEqual([]);
    expect(ctx.db.select().from(schema.trades).all()).toEqual([]);
    expect(ctx.notifications).toEqual([]);
  });
  it('/trade offer then /trade accept moves the dino', async () => {
    seedTradeParks(ctx);
    const d = addDino('a', 'triceratops', { nickname: 'Clover' });
    const offerCmd = fakeCommand({ name: 'trade', sub: 'offer', user: 'a', options: { user: 'b', 'give-dinos': String(d.id) } });
    await tradingModule.commands[0].execute(ctx, offerCmd.asChatInput());
    const list = fakeCommand({ name: 'trade', sub: 'list', user: 'b' });
    await tradingModule.commands[0].execute(ctx, list.asChatInput());
    for (const reply of [offerCmd.replies[0], list.replies[0]]) {
      expect(reply).toMatchObject({ flags: MessageFlags.Ephemeral });
      const embed = (reply as { embeds: EmbedBuilder[] }).embeds[0].toJSON();
      expect(embed.footer?.text).toContain('nicknames');
      expect(JSON.stringify(embed)).not.toContain('Clover');
    }
    expect(ctx.notifications[0].message).toContain('nicknames');
    expect(ctx.notifications[0].message).not.toContain('Clover');
    const t = ctx.db.select().from(schema.trades).where(eq(schema.trades.fromUser, 'a')).get()!;
    const acceptCmd = fakeCommand({ name: 'trade', sub: 'accept', user: 'b', options: { id: t.id } });
    await tradingModule.commands[0].execute(ctx, acceptCmd.asChatInput());
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, d.id)).get()!.userId).toBe('b');
  });
  it('/trade offer with give-food and give-food-qty creates a typed-food trade', async () => {
    ctx.economy.apply('a', { foods: { fish: 10 } }, 'seed', 0);
    const i = fakeCommand({ name: 'trade', sub: 'offer', user: 'a',
      options: { user: 'b', 'give-food': 'fish', 'give-food-qty': 10 } });
    await tradingModule.commands[0].execute(ctx, i.asChatInput());
    const t = ctx.db.select().from(schema.trades).where(eq(schema.trades.fromUser, 'a')).get()!;
    expect(t.offer.foods).toEqual({ fish: 10 });
    const embed = (i.replies[0] as { embeds: Array<{ toJSON(): { description?: string } }> }).embeds[0].toJSON();
    expect(embed.description).toContain('10 Fish');
    expect(ctx.notifications[0].message).not.toContain('nicknames');
  });
  it('/trade offer privately confirms the recipient and ships the trading banner', async () => {
    ctx.economy.apply('a', { foods: { fish: 10 } }, 'seed', 0);
    const i = fakeCommand({ name: 'trade', sub: 'offer', user: 'a',
      options: { user: 'b', 'give-food': 'fish', 'give-food-qty': 10 } });
    await tradingModule.commands[0].execute(ctx, i.asChatInput());
    const payload = i.replies[0] as {
      content?: string;
      embeds: Array<{ toJSON(): { description?: string; image?: { url: string } } }>;
      files?: Array<{ name?: string | null }>;
      allowedMentions?: { users?: string[] };
    };
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(payload.embeds[0].toJSON().description).toContain('<@b>');
    expect(payload.content).toBeUndefined();
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://trading.webp');
    expect(payload.files!.map((f) => f.name)).toContain('trading.webp');
    expect(payload.allowedMentions).toBeUndefined();
  });
  it('/trade accept replies with an illustrated completion embed', async () => {
    ctx.economy.apply('a', { cash: 1_000 }, 'seed', 0);
    const t = createTrade(ctx, 'a', 'b', { ...empty, cash: 100 }, empty);
    const i = fakeCommand({ name: 'trade', sub: 'accept', user: 'b', guild: 'g1', options: { id: t.id } });
    await tradingModule.commands[0].execute(ctx, i.asChatInput());
    const payload = i.replies[0] as {
      embeds: Array<{ toJSON(): { title?: string; image?: { url: string } } }>;
      files?: Array<{ name?: string | null }>;
    };
    expect(payload.embeds[0].toJSON().title).toContain(`Trade #${t.id} completed`);
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://trading.webp');
    expect(payload.files!.map((f) => f.name)).toContain('trading.webp');
  });
  it('/trade offer with a food item but no qty is an ephemeral error', async () => {
    const i = fakeCommand({ name: 'trade', sub: 'offer', user: 'a', options: { user: 'b', 'give-food': 'fish' } });
    await tradingModule.commands[0].execute(ctx, i.asChatInput());
    expect((i.replies[0] as { flags?: unknown }).flags).toBeDefined();
  });
  it('/trade cancel execute cancels a pending trade and unlocks the offer', async () => {
    const ctx = makeCtx();
    const { tradeId, dinoId } = seedPendingTrade(ctx);
    const cmd = tradingModule.commands.find((c) => c.data.name === 'trade')!;
    const i = fakeCommand({ name: 'trade', sub: 'cancel', user: 'a', options: { id: tradeId } });
    await cmd.execute(ctx, i.asChatInput());
    expect(i.replies).toHaveLength(1);
    // '🚫 Trade cancelled.' — src/modules/trading/index.ts:136
    expect(replyText(i.replies[0])).toContain('cancelled');
    expect(ctx.db.select().from(schema.trades).all()[0].status).toBe('cancelled');
    expect(locksFor(ctx, 'a').dinos.has(dinoId)).toBe(false);
  });
});

describe('trade notifications', () => {
  it('offer pings the recipient', async () => {
    ctx.economy.apply('a', { cash: 1_000 }, 'seed', 0);
    const i = fakeCommand({ name: 'trade', sub: 'offer', user: 'a', guild: 'g1', options: { user: 'b', 'give-cash': 100 } });
    await tradingModule.commands[0].execute(ctx, i.asChatInput());
    expect(ctx.notifications).toHaveLength(1);
    expect(ctx.notifications[0].userId).toBe('b');
    expect(ctx.notifications[0].originGuildId).toBeNull();
    expect(ctx.notifications[0].message).toContain('/trade accept');
  });
  it('shares a rolling recipient DM window across senders, servers and restarted handlers', async () => {
    for (const id of ['c', 'd']) getOrCreateUser(ctx, id, id);
    seedTradeParks(ctx);
    const offer = async (c: typeof ctx, from: string, to: string, guild: string) => {
      const i = fakeCommand({ name: 'trade', sub: 'offer', user: from, guild, options: { user: to, 'give-cash': 1 } });
      await tradingModule.commands[0].execute(c, i.asChatInput());
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    };
    const start = 135_000;
    ctx.setNow(start);
    await Promise.all([offer(ctx, 'a', 'b', 'one'), offer(ctx, 'c', 'b', 'two')]);
    expect(ctx.notifications.map(n => n.userId)).toEqual(['b']);
    expect(listTrades(ctx, 'b')).toHaveLength(2);
    const restarted = makeCtx({ db: ctx.db, nowMs: start + 86_400_000 - 1 });
    await offer(restarted, 'd', 'b', 'three');
    await offer(restarted, 'c', 'a', 'two');
    expect(restarted.notifications.map(n => n.userId)).toEqual(['a']);
    expect(listTrades(restarted, 'b')).toHaveLength(3);
    adminReset(restarted, 'b');
    seedTradePark(restarted, 'b');
    await offer(restarted, 'a', 'b', 'four');
    expect(listTrades(restarted, 'b')).toMatchObject([{ fromUser: 'a', createdAt: restarted.now() }]);
    expect(restarted.notifications.map(n => n.userId)).toEqual(['a']);
    restarted.setNow(start + 86_400_000);
    await offer(restarted, 'a', 'b', 'one');
    expect(restarted.notifications.map(n => [n.userId, n.originGuildId])).toEqual([['a', null], ['b', null]]);
  });
  it('keeps a new offer in the recipient’s private list when their DM fails', async () => {
    const channels: string[] = [], dms: string[] = [];
    const target = { client: new Client({ intents: [] }) } as DMChannel;
    const bodies: unknown[] = [];
    const sender = {
      channelSend: async (id: string) => { channels.push(id); },
      dmSend: async (id: string, payload: Parameters<typeof MessagePayload.create>[1]) => {
        dms.push(id);
        bodies.push(MessagePayload.create(target, payload).resolveBody().body);
        throw new Error('synthetic closed DMs');
      },
    };
    ctx.db.insert(schema.guildSettings).values({ guildId: 'g1', notifyChannelId: 'public' }).run();
    ctx.notify = (user, guild, payload) => deliverNotification(sender, ctx, user, guild, payload);
    ctx.economy.apply('a', { cash: 1000 }, 'seed', 0);
    const makeOffer = fakeCommand({ name: 'trade', sub: 'offer', user: 'a', guild: 'g1', options: { user: 'b', 'give-cash': 127 } });
    await routeInteraction(ctx, testRegistry, makeOffer.asInteraction());
    expect(makeOffer.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(channels).toEqual([]);
    const [firstOffer] = listTrades(ctx, 'b');
    const another = fakeCommand({ name: 'trade', sub: 'offer', user: 'a', guild: 'g2', options: { user: 'b', 'give-cash': 3 } });
    await routeInteraction(ctx, testRegistry, another.asInteraction());
    expect(dms).toEqual(['b']);
    const offers = listTrades(ctx, 'b');
    expect(offers).toHaveLength(2);
    expect(bodies).toEqual([expect.objectContaining({ nonce: `trade-${firstOffer.id}`, enforce_nonce: true })]);
    for (const user of ['b', 'outsider']) {
      const list = fakeCommand({ name: 'trade', sub: 'list', user, guild: 'elsewhere' });
      await routeInteraction(ctx, testRegistry, list.asInteraction());
      const payload = list.replies[0] as { embeds: Array<{ toJSON(): { description?: string } }> };
      expect(payload).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(payload.embeds[0].toJSON().description).toContain(user === 'b' ? '127' : 'No pending trades');
    }
  });
  it('recovers a saved listing through the private availability picker after a lost acknowledgement', async () => {
    const i = fakeCommand({ name: 'trade', sub: 'availability', user: 'a', guild: 'g',
      options: { item: 'food:fish', amount: 2 } });
    const interaction = i.asChatInput();
    const reply = vi.spyOn(interaction, 'reply').mockRejectedValueOnce(new Error('synthetic lost acknowledgement'));
    try {
      await routeInteraction(ctx, testRegistry, interaction);
      expect(reply).toHaveBeenLastCalledWith({ content: expect.stringContaining('/trade availability'), flags: MessageFlags.Ephemeral });
      expect(ctx.db.select().from(schema.foodInventory).all()).toContainEqual(expect.objectContaining({ userId: 'a', foodId: 'fish', listedQty: 2 }));
    } finally { reply.mockRestore(); }
  });
  it.each(['offer', 'accept', 'decline'])('still notifies the other participant when the %s reply fails', async sub => {
    ctx.economy.apply('a', { cash: 100 }, 'seed', 0);
    const options: Record<string, string | number> = sub === 'offer' ? { user: 'b', 'give-cash': 1 }
      : { id: createTrade(ctx, 'a', 'b', { ...empty, cash: 1 }, empty).id };
    const i = fakeCommand({ name: 'trade', sub, user: sub === 'offer' ? 'a' : 'b', guild: 'g', options });
    const log = vi.spyOn(logger, 'error');
    Object.assign(i.asInteraction(), { reply: async () => { throw new Error('synthetic reply failure'); } });
    try {
      await routeInteraction(ctx, testRegistry, i.asInteraction());
      expect(log).toHaveBeenCalledWith({ operation: `trade.${sub}`, stage: 'confirmation' }, 'interaction handling failed');
    } finally { log.mockRestore(); }
    expect(ctx.notifications).toHaveLength(1);
    expect(ctx.notifications[0]).toMatchObject({ userId: sub === 'offer' ? 'b' : 'a', originGuildId: null });
    expect(ctx.db.select().from(schema.trades).all().map(row => row.status)).toEqual([
      sub === 'offer' ? 'pending' : sub === 'accept' ? 'accepted' : 'declined',
    ]);
  });
  it('keeps private Discord request bodies out of DM and reply failure logs', async () => {
    const failure = Object.assign(new Error('private fixture message'), {
      status: 403, code: 50007, requestBody: { json: { content: 'private fixture terms' } }, url: 'private fixture URL',
    });
    const warn = vi.spyOn(logger, 'warn'), error = vi.spyOn(logger, 'error');
    try {
      await deliverNotification({ channelSend: async () => {}, dmSend: async () => { throw failure; } }, ctx, 'b', null, 'terms');
      const list = fakeCommand({ name: 'trade', sub: 'list', user: 'b', guild: 'g' });
      Object.assign(list.asInteraction(), { reply: async () => { throw failure; } });
      await routeInteraction(ctx, testRegistry, list.asInteraction());
      const bad = fakeCommand({ name: 'trade', sub: 'accept', user: 'b', guild: 'g', options: { id: 999 } });
      Object.assign(bad.asInteraction(), { reply: async () => { throw failure; } });
      await routeInteraction(ctx, testRegistry, bad.asInteraction());
      expect(error).toHaveBeenCalledWith({ operation: 'trade.accept', stage: 'rejection', status: 403, code: 50007 }, 'interaction handling failed');
      const stale = fakeButton({ customId: 'trade:list:private-owner:2', user: 'visitor', componentIds: [] });
      await routeInteraction(ctx, testRegistry, stale.asInteraction());
      expect(warn).toHaveBeenCalledWith({ operation: 'trade.list', stage: 'stale-control' }, 'component id not present on its message');
      expect(warn).toHaveBeenCalledWith({ status: 403, code: 50007 }, 'notify DM failed');
      expect(error).toHaveBeenCalledWith({ operation: 'trade.list', stage: 'execute', status: 403, code: 50007 }, 'interaction handling failed');
    } finally { warn.mockRestore(); error.mockRestore(); }
  });
  it('accept pings the offerer', async () => {
    ctx.economy.apply('a', { cash: 1_000 }, 'seed', 0);
    const t = createTrade(ctx, 'a', 'b', { dinoIds: [], eggIds: [], cash: 100, foods: {} }, { dinoIds: [], eggIds: [], cash: 0, foods: {} });
    const i = fakeCommand({ name: 'trade', sub: 'accept', user: 'b', guild: 'g1', options: { id: t.id } });
    await tradingModule.commands[0].execute(ctx, i.asChatInput());
    expect(ctx.notifications.some((n) => n.userId === 'a' && n.originGuildId === null && n.message.includes('accepted'))).toBe(true);
  });
  it('decline pings the offerer', async () => {
    ctx.economy.apply('a', { cash: 1_000 }, 'seed', 0);
    const t = createTrade(ctx, 'a', 'b', { dinoIds: [], eggIds: [], cash: 100, foods: {} }, { dinoIds: [], eggIds: [], cash: 0, foods: {} });
    const i = fakeCommand({ name: 'trade', sub: 'decline', user: 'b', guild: 'g1', options: { id: t.id } });
    await tradingModule.commands[0].execute(ctx, i.asChatInput());
    expect(ctx.notifications.some((n) => n.userId === 'a' && n.originGuildId === null && n.message.includes('declined'))).toBe(true);
  });
});

describe('trade list pagination', () => {
  it('has the trade module\'s first ComponentDef under the trade prefix', () => {
    expect(tradingModule.components[0].prefix).toBe('trade');
  });
  it('/trade list with 11 pending trades shows Page 1/2', async () => {
    for (let n = 0; n < 11; n++) {
      ctx.db.insert(schema.trades).values({
        fromUser: 'b', toUser: 'a',
        offer: { dinoIds: [], eggIds: [], cash: 1, foods: {} },
        request: { dinoIds: [], eggIds: [], cash: 0, foods: {} },
        status: 'pending', createdAt: ctx.now(),
      }).run();
    }
    const i = fakeCommand({ name: 'trade', sub: 'list', user: 'a' });
    await tradingModule.commands[0].execute(ctx, i.asChatInput());
    const payload = i.replies[0] as { embeds: Array<{ toJSON(): { footer?: { text: string } } }> };
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(payload.embeds[0].toJSON().footer?.text).toBe('Page 1/2');
  });
  it('a trade:list:a:2 click by \'a\' updates to page 2', async () => {
    for (let n = 0; n < 11; n++) {
      ctx.db.insert(schema.trades).values({
        fromUser: 'b', toUser: 'a',
        offer: { dinoIds: [], eggIds: [], cash: 1, foods: {} },
        request: { dinoIds: [], eggIds: [], cash: 0, foods: {} },
        status: 'pending', createdAt: ctx.now(),
      }).run();
    }
    const b = fakeButton({ customId: 'trade:list:a:2', user: 'a', guild: 'g1' });
    await tradingModule.components[0].execute(ctx, b.asInteraction() as never);
    const payload = b.replies[0] as { embeds: Array<{ toJSON(): { footer?: { text: string } } }> };
    expect(payload.embeds[0].toJSON().footer?.text).toBe('Page 2/2');
    expect(b.replyKinds).toEqual(['reply']);
    expect(b.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    const privateClick = fakeButton({ customId: 'trade:list:a:2', user: 'a', guild: 'g1' });
    Object.assign(privateClick.asInteraction() as object, { message: {
      flags: { has: (flag: number) => flag === MessageFlags.Ephemeral },
    } });
    await tradingModule.components[0].execute(ctx, privateClick.asInteraction() as never);
    expect(privateClick.replyKinds).toEqual(['update']);
  });
  it('rejects another user\'s click', async () => {
    const b = fakeButton({ customId: 'trade:list:a:2', user: 'b', guild: 'g1' });
    await tradingModule.components[0].execute(ctx, b.asInteraction() as never);
    expect((b.replies[0] as { content: string }).content).toContain('Not your');
  });
});

describe('trading visuals', () => {
  it('/trade list attaches the trading banner image and file together', async () => {
    // assets/images/banners/trading.webp ships in the repo, so this exercises
    // the real attached path — asserting the URL without the file (or vice versa)
    // is exactly the broken-image bug this test guards against.
    const i = fakeCommand({ name: 'trade', sub: 'list', user: 'a' });
    await tradingModule.commands[0].execute(ctx, i.asChatInput());
    const payload = i.replies[0] as { embeds: Array<{ toJSON(): { image?: { url: string } } }>; files?: unknown[] };
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://trading.webp');
    expect(payload.files).toHaveLength(1);
  });
});
