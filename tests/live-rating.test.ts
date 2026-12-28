import { parkControlKey } from '../src/modules/park/control-key.js';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { seedTradePark } from './trade-park.js';
import { parkModule } from '../src/modules/park/index.js';
import { formatParkRating } from '../src/data/progression.js';
import { TRADE_EXPIRY_MS } from '../src/data/trade.js';
import { fakeButton, fakeCommand, makeCtx } from './harness.js';
import { DAY_MS } from '../src/core/clock.js';
import { schema } from '../src/core/db/index.js';
import { locksFor } from '../src/core/locks.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { recomputeRating } from '../src/modules/park/rating.js';
import { buildParkSnapshot } from '../src/modules/park/snapshot.js';
import { acceptTrade, createTrade, liveRating } from '../src/modules/trading/service.js';
import { displayScores } from '../src/modules/leaderboards/service.js';

const empty = { dinoIds: [], eggIds: [], cash: 0, foods: {} };
const gift = { ...empty, cash: 1 };
const start = 1_797_687_300_000;

function parks() {
  const ctx = makeCtx({ nowMs: start });
  for (const userId of ['a', 'b']) {
    getOrCreateUser(ctx, userId, userId);
    // 20 park units, one Common at full base comfort. 4.27 stars fed, 1.77 after escape.
    const [lot] = ctx.db.insert(schema.lots).values([['fern'], ['fern','palm_tree','boulder','grass_tuft'],
      ['fern','palm_tree','boulder']].map(decor => ({ userId, type: 'paddock' as const, kind: 'herbivore_paddock',
        level: 4, name: 'Plains', decor }))).returning().all();
    ctx.db.insert(schema.dinos).values({ userId, lotId: lot.id, speciesId: 'triceratops', hunger: 100,
      lastFedAt: start, hatchedAt: start }).run();
    expect(recomputeRating(ctx, userId).rating).toBe(427);
  }
  return ctx;
}

describe('current park stars', () => {
  it('distinguishes 3.99 from 4.00 even when a saved score says the opposite', () => {
    const ctx = makeCtx();
    for (const id of ['a', 'b', 'c']) {
      getOrCreateUser(ctx, id, id);
      seedTradePark(ctx, id, id === 'c');
    }
    ctx.db.update(schema.users).set({ parkRating: 500 }).where(eq(schema.users.discordId, 'c')).run();
    expect(displayScores(ctx, 'rating', 'global', null, new Map()).map(r => formatParkRating(r.value)))
      .toEqual(['4.0', '4.0', '3.99']);
    expect(() => createTrade(ctx, 'a', 'c', gift, empty)).toThrow('4★');
    const trade = createTrade(ctx, 'a', 'b', gift, empty);
    expect(acceptTrade(ctx, 'b', trade.id).status).toBe('accepted');
  });

  it('shows current stars on the private dashboard, tabs and map while keeping the best', async () => {
    const ctx = parks();
    ctx.setNow(start + 7 * DAY_MS);
    const view = fakeCommand({ name: 'park', sub: 'view', user: 'a' });
    await parkModule.commands[0].execute(ctx, view.asChatInput());
    const score = (reply: unknown) => {
      const card = reply as { embeds: Array<{ toJSON(): { fields?: Array<{ name: string; value: string }> } }> };
      return card.embeds[0].toJSON().fields?.find(f => f.name.endsWith('Rating'))?.value;
    };
    expect(score(view.replies[0])).toBe('1.77');
    for (const tab of ['park', 'prestige']) {
      const click = fakeButton({ customId: `park:tab:a:${tab}:${parkControlKey(ctx, 'a')}`, user: 'a' });
      await parkModule.components.find(c => c.prefix === 'park')!.execute(ctx, click.asInteraction() as never);
      expect(score(click.replies[0])).toBe('1.77');
    }
    expect(buildParkSnapshot(ctx, 'a').parkRating).toBe(177);
    expect(ctx.db.select().from(schema.users).get()).toMatchObject({ parkRating: 427, ratingHighWater: 427 });
  });

  it('does not extend reservations after a rating rejection', () => {
    const ctx = parks();
    const egg = ctx.db.insert(schema.eggs).values({ userId: 'a', rarity: 'common', source: 'shop', obtainedAt: start }).returning().get()!;
    const offer = createTrade(ctx, 'a', 'b', { ...empty, eggIds: [egg.id] }, empty);
    ctx.setNow(start + TRADE_EXPIRY_MS - 1);
    expect(() => acceptTrade(ctx, 'b', offer.id)).toThrow('4★');
    expect(locksFor(ctx, 'a').eggs.has(egg.id)).toBe(true);
    ctx.setNow(start + TRADE_EXPIRY_MS);
    expect(locksFor(ctx, 'a').eggs.has(egg.id)).toBe(false);
    expect(() => acceptTrade(ctx, 'b', offer.id)).toThrow(/expired/);
  });

  it.each(['a', 'b'])('checks %s at offer and acceptance, preserving the open offer until recovery', stale => {
    const ctx = parks();
    const egg = ctx.db.insert(schema.eggs).values({ userId: 'a', rarity: 'common', source: 'shop', obtainedAt: start }).returning().get()!;
    const pending = createTrade(ctx, 'a', 'b', { ...gift, eggIds: [egg.id] }, empty);
    ctx.setNow(start + 8 * 3_600_000);
    const feed = (id: string) => ctx.db.update(schema.dinos).set({ lastFedAt: ctx.now() }).where(eq(schema.dinos.userId, id)).run();
    feed(stale === 'a' ? 'b' : 'a');
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = changes();
    expect(() => createTrade(ctx, 'a', 'b', gift, empty)).toThrow('4★');
    expect(() => acceptTrade(ctx, 'b', pending.id)).toThrow('4★');
    expect(changes()).toBe(before);
    expect(locksFor(ctx, 'a').eggs.has(egg.id)).toBe(true);
    expect(ctx.db.select().from(schema.trades).all()).toEqual([pending]);
    feed(stale);
    expect(acceptTrade(ctx, 'b', pending.id).status).toBe('accepted');
    expect(ctx.db.select().from(schema.eggs).get()!.userId).toBe('b');
  });

  it('excludes an unsettled escape from the average when another resident is still happy', () => {
    const ctx = parks();
    ctx.setNow(start + 7 * DAY_MS);
    const lotId = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, 'a')).get()!.lotId;
    ctx.db.insert(schema.dinos).values({ userId: 'a', speciesId: 'triceratops', lotId,
      hunger: 100, lastFedAt: ctx.now(), hatchedAt: ctx.now() }).run();
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = changes();
    // Same species, one full-comfort resident. Including both would give 302.
    expect(liveRating(ctx, 'a')).toBe(427);
    expect(displayScores(ctx, 'rating', 'global', null, new Map()).map(r => r.value)).toEqual([427, 177]);
    expect(buildParkSnapshot(ctx, 'a', 'showcase').parkRating).toBe(427);
    expect(changes()).toBe(before);
    expect(ctx.db.select().from(schema.dinos).all().every(d => d.escapedAt === null)).toBe(true);
  });

  it('shows the same decayed stars in both scopes and the shared map without recording any changes', () => {
    const ctx = parks();
    ctx.db.insert(schema.leaderboardMembers).values({ userId: 'a', guildId: 'g', discordJoinedAt: 100 }).run();
    ctx.setNow(start + 7 * DAY_MS);
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = changes();
    expect(liveRating(ctx, 'a')).toBe(177);
    expect(displayScores(ctx, 'rating', 'global', null, new Map()).map(r => r.value)).toEqual([177, 177]);
    expect(displayScores(ctx, 'rating', 'server', 'g', new Map([['a', 100]])).map(r => r.value)).toEqual([177]);
    expect(buildParkSnapshot(ctx, 'a', 'showcase')).toMatchObject({ parkRating: 177, cash: null, dinoCount: 0 });
    expect(changes()).toBe(before);
    expect(ctx.db.select().from(schema.users).get()).toMatchObject({ parkRating: 427, ratingHighWater: 427 });
    expect(ctx.db.select().from(schema.dinos).get()!.escapedAt).toBeNull();
  });
});
