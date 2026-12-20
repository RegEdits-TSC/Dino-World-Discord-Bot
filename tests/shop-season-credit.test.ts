import { afterEach, beforeEach, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { routeInteraction } from '../src/core/router.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { protectPausedHubVisit, rollDailyQuests } from '../src/modules/daily/service.js';
import { fakeCommand, makeCtx, newFoodOrder, testRegistry } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { buildLot, collectIncome, openParkFromHub } from '../src/modules/park/service.js';
import { buyEgg, buyFood, eggPriceAt, lastFoodReceipt } from '../src/modules/shop/service.js';
import { seasonPoints } from '../src/modules/daily/season.js';
import { readStat } from '../src/core/stats.js';

const DAY = 86_400_000;
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: DAY - 1 });
  ctx.config.modules.daily = true;
  for (const id of ['bulk', 'split']) {
    ctx.setNow(DAY - 2);
    openParkFromHub(ctx, id, id, ctx.now());
    ctx.setNow(DAY - 1);
    ctx.economy.apply(id, { cash: 3500 }, 'fixture', ctx.now());
  }
});
afterEach(() => ctx.db.$client.close());

it('awards the same shopping point for ten ferns bought together or separately', () => {
  buyFood(ctx, 'bulk', 'ferns', 10, newFoodOrder(ctx));
  for (let i = 0; i < 10; i++) buyFood(ctx, 'split', 'ferns', 1, newFoodOrder(ctx));
  expect(['bulk', 'split'].map(id => seasonPoints(ctx, id))).toEqual([1, 1]);
  expect(['bulk', 'split'].map(id => readStat(ctx, id, 'shop_purchases'))).toEqual([1, 10]);
});

it('shares credit across food and eggs, skips receipt retries and opens at UTC midnight', () => {
  const card = { messageId: 'egg-card', park: parkControlKey(ctx, 'bulk')!, price: eggPriceAt('common', ctx.now()) };
  buyEgg(ctx, 'bulk', 'common', card);
  buyFood(ctx, 'bulk', 'ferns', 1, newFoodOrder(ctx));
  buyFood(ctx, 'split', 'ferns', 1, newFoodOrder(ctx));
  buyEgg(ctx, 'split', 'common');
  expect(['bulk', 'split'].map(id => seasonPoints(ctx, id))).toEqual([1, 1]);
  ctx.setNow(DAY);
  expect(() => buyEgg(ctx, 'bulk', 'common', card)).toThrow(/already used/);
  expect(seasonPoints(ctx, 'bulk')).toBe(1);
  buyFood(ctx, 'bulk', 'ferns', 1, newFoodOrder(ctx));
  expect(seasonPoints(ctx, 'bulk')).toBe(2);
  ctx.setNow(30 * DAY);
  buyFood(ctx, 'bulk', 'ferns', 1, newFoodOrder(ctx));
  expect(seasonPoints(ctx, 'bulk')).toBe(1);
});

it('keeps a repeated food interaction from spending the following day’s point', () => {
  buyFood(ctx, 'bulk', 'ferns', 1, { id: 'order', createdAt: DAY - 1 });
  const balances = () => ({
    wallets: ctx.db.select().from(schema.users).all(),
    food: ctx.db.select().from(schema.foodInventory).all(),
    orders: readStat(ctx, 'bulk', 'shop_purchases'),
    score: seasonPoints(ctx, 'bulk'),
  });
  const before = balances();
  ctx.setNow(DAY);
  expect(buyFood(ctx, 'bulk', 'ferns', 1, { id: 'order', createdAt: DAY - 1 }).replay).toBe(true);
  expect(balances()).toEqual(before);
  buyFood(ctx, 'bulk', 'ferns', 1, { id: 'new-order', createdAt: DAY });
  expect(seasonPoints(ctx, 'bulk')).toBe(2);
});

it('delivers food once behind the board and saves the point for a new order after recovery', async () => {
  Object.assign(ctx.config.modules, { shop: true, hub: true, park: true });
  ctx.setNow(DAY);
  rollDailyQuests(ctx, 'bulk');
  const park = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'bulk')).get()!;
  const buy = async (interactionId: string, createdTimestamp: number) => {
    const cmd = fakeCommand({ name: 'shop', sub: 'food', user: 'bulk', guild: 'g', interactionId,
      createdTimestamp, options: { item: 'ferns', units: 2 } });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
    return cmd.replies[0];
  };
  const before = park().cash;
  ctx.setNow(DAY - 1);
  await buy('100', DAY - 1);
  const receipt = lastFoodReceipt(ctx, 'bulk')!;
  expect(receipt).toMatchObject({ name: 'Ferns', units: 2, at: DAY - 1 });
  expect(park().cash).toBe(before - receipt.total);
  expect(ctx.economy.getFoodInventory('bulk').ferns).toBe(12);
  expect(readStat(ctx, 'bulk', 'shop_purchases')).toBe(1);
  expect(park().lastShopCreditDay).toBeNull();
  expect(seasonPoints(ctx, 'bulk')).toBe(0);
  // Another player's valid board and shared point are independent.
  buyFood(ctx, 'split', 'ferns', 1, newFoodOrder(ctx));
  expect(seasonPoints(ctx, 'split')).toBe(1);
  ctx.setNow(DAY);
  expect(await buy('100', DAY - 1)).toMatchObject({ content: expect.stringContaining('already processed') });
  expect(park().cash).toBe(before - receipt.total);
  expect(lastFoodReceipt(ctx, 'bulk')).toEqual(receipt);
  expect(park().lastShopCreditDay).toBeNull();
  await buy('101', DAY);
  expect(ctx.economy.getFoodInventory('bulk').ferns).toBe(14);
  expect(park().lastShopCreditDay).toBe(1);
  expect(seasonPoints(ctx, 'bulk')).toBe(1);
  buyEgg(ctx, 'bulk', 'common');
  expect(readStat(ctx, 'bulk', 'shop_purchases')).toBe(3);
  expect(readStat(ctx, 'bulk', 'shop_season_credits')).toBe(1);
});

it('honors a later paused Hub visit without moving the previous shopping date', () => {
  buyFood(ctx, 'bulk', 'ferns', 1, newFoodOrder(ctx));
  ctx.setNow(2 * DAY);
  Object.assign(ctx.config.modules, { daily: false, hub: true });
  protectPausedHubVisit(ctx, 'bulk', ctx.now());
  ctx.setNow(2 * DAY - 1);
  ctx.config.modules.daily = true;
  buyFood(ctx, 'bulk', 'ferns', 1, newFoodOrder(ctx));
  const marker = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'bulk')).get()!.lastShopCreditDay;
  expect(marker()).toBe(0);
  expect(readStat(ctx, 'bulk', 'shop_purchases')).toBe(2);
  expect(seasonPoints(ctx, 'bulk')).toBe(1);
  ctx.setNow(2 * DAY);
  buyEgg(ctx, 'bulk', 'common');
  expect(marker()).toBe(2);
  expect(seasonPoints(ctx, 'bulk')).toBe(2);
});

it('unwinds an early order if the lifetime write fails and accepts the same order on retry', () => {
  ctx.setNow(DAY);
  rollDailyQuests(ctx, 'bulk');
  ctx.setNow(DAY - 1);
  const order = { id: 'retry', createdAt: ctx.now() };
  const buy = () => buyFood(ctx, 'bulk', 'ferns', 2, order);
  const park = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'bulk')).get()!;
  const before = park();
  ctx.db.$client.exec(`CREATE TRIGGER fail_count BEFORE INSERT ON user_stats WHEN NEW.stat='shop_purchases'
    BEGIN SELECT RAISE(ABORT,'synthetic count failure'); END`);
  expect(buy).toThrow('synthetic count failure');
  expect(park()).toEqual(before);
  expect(ctx.economy.getFoodInventory('bulk').ferns).toBe(10);
  expect(lastFoodReceipt(ctx, 'bulk')).toBeNull();
  ctx.db.$client.exec('DROP TRIGGER fail_count');
  const paid = buy();
  expect(paid.replay).toBe(false);
  expect(buy()).toMatchObject({ replay: true, receiptId: paid.receiptId });
  expect(park().cash).toBe(before.cash - paid.total);
  expect(ctx.economy.getFoodInventory('bulk').ferns).toBe(12);
  expect(readStat(ctx, 'bulk', 'shop_purchases')).toBe(1);
  expect(park().lastShopCreditDay).toBeNull();
});

it('credits the first successful order once daily progression is enabled', () => {
  ctx.config.modules.daily = false;
  buyFood(ctx, 'bulk', 'ferns', 1, newFoodOrder(ctx));
  expect(readStat(ctx, 'bulk', 'shop_season_credits')).toBe(0);
  ctx.config.modules.daily = true;
  expect(() => buyFood(ctx, 'bulk', 'ferns', 10000, newFoodOrder(ctx))).toThrow();
  buyFood(ctx, 'bulk', 'ferns', 1, newFoodOrder(ctx));
  expect(seasonPoints(ctx, 'bulk')).toBe(1);
  expect(readStat(ctx, 'bulk', 'shop_purchases')).toBe(2);
});

it('pays equal cash and one separate collection point for one visit or eight on the same UTC day', () => {
  const start = DAY;
  ctx.setNow(start);
  for (const id of ['once','hourly']) openParkFromHub(ctx, id, id, ctx.now());
  for (const id of ['once','hourly']) {
    ctx.economy.apply(id, { cash: 3500 }, 'fixture', start);
    buyFood(ctx, id, 'ferns', 1, newFoodOrder(ctx));
    const lot = buildLot(ctx, id, 'herbivore_paddock');
    ctx.db.insert(schema.dinos).values({ userId: id, lotId: lot.id, speciesId: 'triceratops',
      hunger: 100, lastFedAt: start, hatchedAt: start }).run();
    expect(collectIncome(ctx, id).amount).toBe(0);
    expect(readStat(ctx, id, 'collection_season_credits')).toBe(0);
  }
  let installments = 0;
  for (let hour = 1; hour <= 8; hour++) {
    ctx.setNow(start + hour * 3_600_000);
    installments += collectIncome(ctx, 'hourly').amount;
  }
  expect(installments).toBeGreaterThan(0);
  expect(collectIncome(ctx, 'once').amount).toBe(installments);
  for (const id of ['once','hourly']) {
    expect(readStat(ctx, id, 'collection_season_credits')).toBe(1);
    expect(readStat(ctx, id, 'shop_season_credits')).toBe(1);
    expect(seasonPoints(ctx, id)).toBe(2);
    buyFood(ctx, id, 'ferns', 1, newFoodOrder(ctx));
    expect(collectIncome(ctx, id).amount).toBe(0);
    expect(seasonPoints(ctx, id)).toBe(2);
  }
  expect(['once','hourly'].map(id => readStat(ctx, id, 'income_collections'))).toEqual([1,8]);
  ctx.setNow(2 * DAY);
  expect(collectIncome(ctx, 'once').amount).toBeGreaterThan(0);
  expect(readStat(ctx, 'once', 'collection_season_credits')).toBe(2);
});

it('rolls back the order, daily marker and counters if recording the point fails', () => {
  const db = ctx.db.$client;
  const wallet = () => db.prepare("SELECT cash,last_shop_credit_day FROM users WHERE discord_id='bulk'").get();
  const before = wallet();
  db.exec(`CREATE TRIGGER fail_credit BEFORE INSERT ON user_stats WHEN NEW.stat='shop_season_credits'
    BEGIN SELECT RAISE(ABORT,'synthetic credit failure'); END`);
  expect(() => buyFood(ctx, 'bulk', 'ferns', 1, newFoodOrder(ctx))).toThrow();
  expect(wallet()).toEqual(before);
  expect(readStat(ctx, 'bulk', 'shop_purchases')).toBe(0);
  db.exec('DROP TRIGGER fail_credit');
  buyFood(ctx, 'bulk', 'ferns', 1, newFoodOrder(ctx));
  expect(seasonPoints(ctx, 'bulk')).toBe(1);
});
