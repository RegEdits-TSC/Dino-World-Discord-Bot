import { afterEach, beforeEach, expect, it } from 'vitest';
import { makeCtx, newFoodOrder } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { readStat } from '../src/core/stats.js';
import { DAY_MS } from '../src/core/clock.js';
import { SEASON_DAYS } from '../src/core/world.js';
import { allSpecies } from '../src/data/species/index.js';
import { seasonScores } from '../src/modules/leaderboards/service.js';
import { openParkFromHub } from '../src/modules/park/service.js';
import { recomputeRating } from '../src/modules/park/rating.js';
import { acceptTrade, createTrade } from '../src/modules/trading/service.js';
import { buyFood } from '../src/modules/shop/service.js';
import { seasonView } from '../src/modules/daily/season.js';
import { seasonPayload } from '../src/modules/daily/season-embeds.js';

const start = 700 * SEASON_DAYS * DAY_MS;
const empty = { dinoIds: [], eggIds: [], cash: 0, foods: {} };
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: start - 2 });
  ctx.config.modules.daily = true;
  ctx.db.update(schema.tradeSeasonRelease).set({ firstSeason: 700 }).run();
  for (const userId of ['a', 'b', 'c', 'd', 'e']) {
    openParkFromHub(ctx, userId, userId, ctx.now());
    ctx.db.insert(schema.dinos).values(allSpecies().map(s => ({
      userId, speciesId: s.id, hunger: 100, lastFedAt: ctx.now(), hatchedAt: ctx.now(),
    }))).run();
    recomputeRating(ctx, userId);
  }
  ctx.setNow(start);
});
afterEach(() => ctx.db.$client.close());

function gift(from: string, to: string, returned = 0) {
  const trade = createTrade(ctx, from, to, { ...empty, cash: 1 }, { ...empty, cash: returned });
  acceptTrade(ctx, to, trade.id);
}
function commerce(id: string) {
  return seasonView(ctx, id)?.breakdown.find(b => b.source.id === 'commerce')?.points ?? 0;
}
function label() {
  return seasonPayload(seasonView(ctx, 'a')!, 'a', 'fixture').embeds[0]!.toJSON().fields![0]!.value;
}

it('limits Commerce per park across partners while preserving actual transfers, lifetime and shopping', () => {
  const cash = () => ctx.db.$client.prepare("select cash from users where discord_id='a'").pluck().get() as number;
  const before = cash();
  for (const giver of ['b', 'c', 'd', 'e']) gift(giver, 'a');
  expect(cash()).toBe(before + 4);
  expect(['a', 'b', 'c', 'd', 'e'].map(commerce)).toEqual([15, 15, 15, 15, 15]);
  expect(readStat(ctx, 'a', 'trades_completed')).toBe(4);
  buyFood(ctx, 'a', 'ferns', 1, newFoodOrder(ctx));
  buyFood(ctx, 'a', 'ferns', 1, newFoodOrder(ctx));
  expect(commerce('a')).toBe(16);
  expect(seasonScores(ctx).get('a')).toBe(seasonView(ctx, 'a')!.headStart + 16);
  expect(label()).toContain('trade or gift');
});

it('keeps current terms for every park and switches together at rollover', () => {
  ctx.setNow(start - 1);
  gift('b', 'a');
  gift('c', 'a');
  expect(commerce('a')).toBe(30);
  expect(label()).not.toContain('trade or gift');
  ctx.setNow(start);
  gift('a', 'b');
  gift('d', 'a');
  expect(commerce('a')).toBe(15);
  expect(commerce('d')).toBe(15);
});

it('reopens at UTC midnight, resists a clock correction and stops at the category cap', () => {
  ctx.setNow(start + DAY_MS - 1);
  gift('a', 'b');
  ctx.setNow(start + DAY_MS);
  gift('a', 'c');
  ctx.setNow(start + DAY_MS - 1);
  gift('d', 'a');
  expect(commerce('a')).toBe(30);
  expect(commerce('d')).toBe(15);
  for (const day of [2, 3, 4]) {
    ctx.setNow(start + DAY_MS * day);
    gift('a', 'b');
    expect(commerce('a')).toBe(Math.min(60, (day + 1) * 15));
  }
});

it('keeps both boards flat when the clock returns to an earlier season', () => {
  const next = start + SEASON_DAYS * DAY_MS;
  ctx.setNow(next - 1);
  gift('b', 'a');
  const points = seasonView(ctx, 'a')!.points;
  ctx.setNow(next);
  gift('b', 'a');
  gift('e', 'a');
  expect(commerce('a')).toBe(15);
  ctx.setNow(next - 1);
  expect(seasonView(ctx, 'a')!.points).toBe(points);
  expect(seasonScores(ctx).get('a')).toBe(points);
  gift('c', 'a');
  gift('d', 'a');
  expect(readStat(ctx, 'a', 'trades_completed')).toBe(5);
  expect(seasonView(ctx, 'a')!.points).toBe(points);
  expect(seasonScores(ctx).get('a')).toBe(points);
  expect(commerce('c')).toBe(15);
  ctx.setNow(next);
  expect(commerce('a')).toBe(15);
  gift('a', 'c');
  expect(commerce('a')).toBe(15);
});

it('does not spend an allowance on a neutral swap or during a pause', () => {
  gift('b', 'a', 1);
  ctx.config.modules.daily = false;
  gift('c', 'a');
  ctx.config.modules.daily = true;
  expect(commerce('a')).toBe(0);
  gift('a', 'b');
  gift('d', 'a');
  expect(commerce('a')).toBe(15);
  expect(commerce('b')).toBe(15);
  expect(readStat(ctx, 'a', 'trades_completed')).toBe(3);
});

it('rolls back both allowances and the pair record if the second credit fails', () => {
  const t = createTrade(ctx, 'b', 'a', { ...empty, cash: 1 }, empty);
  ctx.db.$client.exec("CREATE TRIGGER fail_credit BEFORE INSERT ON user_stats WHEN NEW.user_id='a' BEGIN SELECT RAISE(ABORT,'fixture'); END;");
  expect(() => acceptTrade(ctx, 'a', t.id)).toThrow('fixture');
  ctx.db.$client.exec('DROP TRIGGER fail_credit');
  expect(commerce('b')).toBe(0);
  acceptTrade(ctx, 'a', t.id);
  expect(['a', 'b'].map(commerce)).toEqual([15, 15]);
});
