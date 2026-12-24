import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { describe, it, expect, beforeEach } from 'vitest';
import type { EmbedBuilder } from 'discord.js';
import { MessageFlags } from 'discord.js';
import { routeInteraction } from '../src/core/router.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { makeCtx, fakeCommand, fakeButton, fakeAutocomplete, testRegistry, replyText } from './harness.js';
import { confirmRescue } from './rescue-confirm.js';
import { getOrCreateUser, buildLot } from '../src/modules/park/service.js';
import { decorateLot } from '../src/modules/park/dinos.js';
import { feedDino, feedAll, previewStoredMeals, rescueDino, feedCostFor, CareError } from '../src/modules/care/service.js';
import { careModule } from '../src/modules/care/index.js';
import { schema } from '../src/core/db/index.js';
import { eq, and } from 'drizzle-orm';
import { readStat } from '../src/core/stats.js';
import { FEED_BATCH_REASON, readFeedBatch } from '../src/core/economy.js';
import { adminReverse, movementOf, movedNothing } from '../src/modules/admin/service.js';
import { ledgerPayload } from '../src/modules/admin/ledger.js';
import { VERY_HUNGRY_MS } from '../src/core/autocomplete.js';

const H = 3_600_000;
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx(); getOrCreateUser(ctx, 'u1', 'Reg'); ctx.economy.apply('u1', { foods: { ferns: 1_000 } }, 'seed', 0); });
const addDino = (over: Record<string, unknown> = {}) =>
  ctx.db.insert(schema.dinos).values({ userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0, ...over }).returning().get();
const food = () => ctx.economy.getFoodInventory('u1').ferns ?? 0;
const dinoRow = (id: number) => ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, id)).get()!;

describe('Feed All park lifetime', () => {
  const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();

  it.each([false, true])('does not recreate an account deleted during acknowledgement (stored %s)', async stored => {
    const i = fakeCommand({ name: 'feed', sub: 'all', user: 'u1', options: { include_stored: stored } });
    const raw = i.asChatInput();
    const defer = raw.deferReply.bind(raw);
    let after: unknown;
    Object.assign(raw, { deferReply: async () => {
      await defer({ flags: MessageFlags.Ephemeral });
      const token = beginDeletion(ctx, 'u1')!;
      expect(resolveDeletion(ctx, 'u1', token, true, raw.createdTimestamp + 1)).toBe('deleted');
      after = writes();
    } });
    await routeInteraction(ctx, testRegistry, raw, dailyRouterHooks);
    expect(replyText(i.replies[0])).toContain('expired');
    expect(parkControlKey(ctx, 'u1')).toBeUndefined();
    expect(writes()).toEqual(after);
    // The very same request delivered after deletion is still expired.
    const replay = fakeCommand({ name: 'feed', sub: 'all', user: 'u1', createdTimestamp: raw.createdTimestamp });
    await routeInteraction(ctx, testRegistry, replay.asInteraction(), dailyRouterHooks);
    expect(replyText(replay.replies[0])).toContain('expired');
    expect(writes()).toEqual(after);
  });

  it('rejects a slash command created between the removal request and its application', async () => {
    ctx.setNow(300);
    adminReset(ctx, 'u1', 100);
    const reject = async () => {
      const i = fakeCommand({ user: 'u1', name: 'feed', sub: 'all', createdTimestamp: 200 });
      const before = writes();
      await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
      expect(replyText(i.replies[0])).toContain('expired');
      expect(writes()).toEqual(before);
    };
    await reject();
    resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true, 100);
    await reject();
    getOrCreateUser(ctx, 'u1', 'Replacement');
    await reject();
  });

  it.each(['hub', 'park'])('keeps a committed %s receipt free of another park’s controls', async prefix => {
    ctx.economy.apply('u1', { cash: 50000 }, 'seed', ctx.now());
    addDino({ lotId: buildLot(ctx, 'u1', 'herbivore_paddock').id, hunger: 50 });
    const old = parkControlKey(ctx, 'u1');
    const b = fakeButton({ user: 'u1', customId: `${prefix}:feedall:u1:${old}` });
    const transaction = ctx.db.transaction.bind(ctx.db);
    let after: unknown;
    // Inject removal immediately after the outermost charge has committed.
    Object.assign(ctx.db, { transaction: (...args: Parameters<typeof transaction>) => {
      const result = transaction(...args);
      if (!ctx.db.$client.inTransaction && result && typeof result === 'object' && 'fed' in result) {
        if (prefix === 'hub') adminReset(ctx, 'u1');
        else resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true);
        after = writes();
      }
      return result;
    } });
    await routeInteraction(ctx, testRegistry, b.asInteraction(), dailyRouterHooks);
    expect(replyText(b.replies[0])).toContain('Fed');
    expect(b.replies[0]).toMatchObject({ embeds: [], components: [] });
    expect(parkControlKey(ctx, 'u1')).not.toBe(old);
    expect(writes()).toEqual(after);
  });

  it.each(['reset', 'creation'])('does not spend when the command was issued inside a %s commit', async action => {
    if (action === 'creation') resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true, 20);
    ctx.setNow(100);
    ctx.db.transaction(() => {
      if (action === 'reset') adminReset(ctx, 'u1', 80);
      else getOrCreateUser(ctx, 'u1', 'Replacement');
      // Time passes while the outer transaction is still uncommitted.
      ctx.setNow(300);
    });
    // An arbitrary ledger writer may have sampled its clock before commit.
    ctx.economy.apply('u1', { cash: 50000, foods: { ferns: 30 } }, 'seed', 100);
    addDino({ lotId: buildLot(ctx, 'u1', 'herbivore_paddock').id, hunger: 50 });
    const before = writes();
    const i = fakeCommand({ user: 'u1', name: 'feed', sub: 'all', createdTimestamp: 200 });
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    expect(replyText(i.replies[0])).toContain('expired');
    expect(writes()).toEqual(before);
  });

  it('confirms a housed-only meal when no ledger entry establishes a current park', async () => {
    adminReset(ctx, 'u1');
    const lot = ctx.db.insert(schema.lots).values({ userId: 'u1', type: 'paddock', kind: 'herbivore_paddock', name: 'Pen' }).returning().get();
    const resident = addDino({ lotId: lot.id, hunger: 50 });
    const stored = addDino({ hunger: 50 });
    ctx.db.update(schema.foodInventory).set({ qty: 50 }).where(eq(schema.foodInventory.foodId, 'ferns')).run();
    const before = writes();
    const i = fakeCommand({ user: 'u1', name: 'feed', sub: 'all' });
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    expect(writes()).toEqual(before);
    expect(replyText(i.replies[0])).toContain('1 housed and 0 stored');
    const card = i.replies[0] as { components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
    const b = fakeButton({ user: 'u1', customId: card.components[0].toJSON().components[0].custom_id });
    await routeInteraction(ctx, testRegistry, b.asInteraction(), dailyRouterHooks);
    expect(dinoRow(resident.id).hunger).toBe(100);
    expect(dinoRow(stored.id).hunger).toBe(50);
  });

  it('lets another owner reset without expiring this park’s pending meal', async () => {
    ctx.economy.apply('u1', { cash: 50000 }, 'seed', ctx.now());
    const resident = addDino({ lotId: buildLot(ctx, 'u1', 'herbivore_paddock').id, hunger: 50 });
    getOrCreateUser(ctx, 'other', 'Other');
    ctx.setNow(300);
    adminReset(ctx, 'other', 300);
    const i = fakeCommand({ user: 'u1', name: 'feed', sub: 'all', createdTimestamp: 200 });
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    expect(dinoRow(resident.id).hunger).toBe(100);
  });

  it('accepts a current Hub meal even when another park resets during acknowledgement', async () => {
    getOrCreateUser(ctx, 'other', 'Other');
    ctx.economy.apply('u1', { cash: 50000 }, 'seed', ctx.now());
    const d = addDino({ lotId: buildLot(ctx, 'u1', 'herbivore_paddock').id, hunger: 50 });
    const b = fakeButton({ user: 'u1', customId: `hub:feedall:u1:${parkControlKey(ctx, 'u1')}` });
    const raw = b.asInteraction() as import('discord.js').ButtonInteraction;
    const defer = raw.deferUpdate.bind(raw);
    Object.assign(raw, { deferUpdate: async () => {
      await defer();
      adminReset(ctx, 'other', raw.createdTimestamp + 1);
    } });
    await routeInteraction(ctx, testRegistry, raw, dailyRouterHooks);
    expect(dinoRow(d.id).hunger).toBe(100);
    expect(replyText(b.replies[0])).toContain('Fed');
  });

  it('rejects a stored plan if its owner resets during confirmation', async () => {
    addDino({ hunger: 50 });
    const plan = previewStoredMeals(ctx, 'u1');
    const b = fakeButton({ user: 'u1', customId: `care:bulk:u1:${plan.key}` });
    const raw = b.asInteraction() as import('discord.js').ButtonInteraction;
    const defer = raw.deferUpdate.bind(raw);
    let after: unknown;
    Object.assign(raw, { deferUpdate: async () => {
      await defer();
      adminReset(ctx, 'u1');
      addDino({ hunger: 50 });
      after = writes();
    } });
    await routeInteraction(ctx, testRegistry, raw, dailyRouterHooks);
    expect(replyText(b.replies[0])).toContain('expired');
    expect(writes()).toEqual(after);
  });

  it.each(['alert', 'hub', 'park'])('refuses stale and unbound %s cards before player updates', async prefix => {
    const old = parkControlKey(ctx, 'u1');
    const cmd = `${prefix}:feedall:u1`;
    const first = fakeButton({ user: 'u1', customId: `${cmd}:${old}` });
    const raw = first.asInteraction() as import('discord.js').ButtonInteraction;
    const defer = raw.deferUpdate.bind(raw);
    let after: unknown;
    Object.assign(raw, { deferUpdate: async () => {
      await defer();
      adminReset(ctx, 'u1');
      ctx.economy.apply('u1', { cash: 50000, foods: { ferns: 30 } }, 'seed', ctx.now());
      addDino({ lotId: buildLot(ctx, 'u1', 'herbivore_paddock').id, hunger: 50 });
      after = writes();
    } });
    await routeInteraction(ctx, testRegistry, raw, dailyRouterHooks);
    expect(replyText(first.replies[0])).toContain('expired');
    expect(writes()).toEqual(after);
    for (const customId of [cmd, `${cmd}:${old}`]) {
      const stale = fakeButton({ user: 'u1', customId });
      await routeInteraction(ctx, testRegistry, stale.asInteraction(), dailyRouterHooks);
      expect(replyText(stale.replies[0])).toContain('expired');
      expect(writes()).toEqual(after);
    }
    const current = fakeButton({ user: 'u1', customId: `${cmd}:${parkControlKey(ctx, 'u1')}` });
    const before = food();
    await routeInteraction(ctx, testRegistry, current.asInteraction(), dailyRouterHooks);
    expect(food()).toBe(before - 5);
  });
});

describe('feedDino', () => {
  it('charges once at exactly 95% even after four rapid, alternating feed attempts', () => {
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', 0);
    const d = addDino({ lotId: buildLot(ctx, 'u1', 'herbivore_paddock').id });
    const first = 2.4 * H; // A standard housed animal loses 5% in 2h 24m.
    const before = food();
    ctx.setNow(first - 1);
    expect(() => feedDino(ctx, 'u1', d.id, 'ferns')).toThrow(/95%/);
    expect(feedAll(ctx, 'u1').fed).toHaveLength(0);
    ctx.setNow(first);
    expect(feedAll(ctx, 'u1').fed).toHaveLength(1);
    ctx.setNow(first + 1);
    expect(feedAll(ctx, 'u1').fed).toHaveLength(0);
    for (const t of [1000, 1001]) {
      ctx.setNow(first + t);
      expect(() => feedDino(ctx, 'u1', d.id)).toThrow(/95%/);
    }
    expect(readStat(ctx, 'u1', 'dinos_fed')).toBe(1);
    expect(food()).toBe(before - 5);
    expect(dinoRow(d.id).lastFedAt).toBe(first);
  });

  it('requires an explicit premium choice above 95%, without credit, even if it is the only food', () => {
    ctx.db.delete(schema.foodInventory).run();
    ctx.economy.apply('u1', { foods: { royal_greens: 10 } }, 'seed', 0);
    const d = addDino({ hunger: 96 });
    expect(() => feedDino(ctx, 'u1', d.id)).toThrow(/95%/);
    expect(feedDino(ctx, 'u1', d.id, 'royal_greens').topUp).toBe(true);
    expect(dinoRow(d.id).hunger).toBe(150);
    expect(readStat(ctx, 'u1', 'dinos_fed')).toBe(0);
    expect(() => feedDino(ctx, 'u1', d.id)).toThrow(/No Ferns spent\.$/);
    const other = addDino({ hunger: 95 });
    expect(feedDino(ctx, 'u1', other.id).topUp).toBe(false);
    expect(readStat(ctx, 'u1', 'dinos_fed')).toBe(1);
  });

  it('refills hunger to 100, charges feed cost, stamps lastFedAt', () => {
    const d = addDino({ hunger: 50 });
    ctx.setNow(24 * H);
    const before = food();
    const res = feedDino(ctx, 'u1', d.id);               // triceratops = common, feedCost 5
    expect(res.cost).toBe(5);
    expect(res.food.id).toBe('ferns');
    expect(food()).toBe(before - 5);
    const row = dinoRow(d.id);
    expect(row.hunger).toBe(100);
    expect(row.lastFedAt).toBe(24 * H);
  });
  it('refuses to feed an escaped dino', () => {
    const d = addDino({ escapedAt: 1 });
    expect(() => feedDino(ctx, 'u1', d.id)).toThrow(CareError);
  });
  it('hard-blocks feeding wrong-diet food even when named explicitly', () => {
    const d = addDino();                                       // triceratops, herbivore
    expect(() => feedDino(ctx, 'u1', d.id, 'fish'))
      .toThrow("Triceratops is a herbivore — it won't eat Fish.");
  });
  it('auto-picks the cheapest owned matching item and overfills with premium', () => {
    ctx.economy.apply('u1', { foods: { royal_greens: 100 } }, 'seed', 0);
    const d = addDino({ hunger: 80 });
    // ferns (tier 1) owned from the task-wide seed — auto-pick prefers them over royal_greens
    const auto = feedDino(ctx, 'u1', d.id);
    expect(auto.food.id).toBe('ferns');
    const premium = feedDino(ctx, 'u1', d.id, 'royal_greens');
    expect(premium.food.fillTo).toBe(150);
    expect(dinoRow(d.id).hunger).toBe(150);
    const before = () => ({
      dino: dinoRow(d.id), pantry: ctx.economy.getFoodInventory('u1'),
      transactions: ctx.db.select().from(schema.txLog).all(), stats: ctx.db.select().from(schema.userStats).all(),
      park: ctx.db.select().from(schema.users).get(),
    });
    const snapshot = before();
    for (const meal of ['ferns', 'royal_greens']) {
      expect(() => feedDino(ctx, 'u1', d.id, meal)).toThrow('already at least');
      expect(before()).toEqual(snapshot);
    }
  });
  it('errors with a shop hint when no matching-diet food is held', () => {
    ctx.db.delete(schema.foodInventory).run();
    const d = addDino({ hunger: 95 });
    expect(() => feedDino(ctx, 'u1', d.id)).toThrow('You have no herbivore food — buy Ferns with /shop food.');
  });

  it('discounts feed cost for Thrifty and surcharges it for Gluttonous', () => {
    expect(feedCostFor('rare', [], 0)).toBe(20);
    expect(feedCostFor('rare', ['thrifty'], 0)).toBe(15);
    expect(feedCostFor('rare', ['gluttonous'], 0)).toBe(25);
  });

  it('discounts a common feed cost to a sensible positive amount', () => {
    // Not a floor-guard test: common feedCost 5 * thrifty 0.75 = 3.75, well clear of the
    // Math.max(1, ...) floor in feedCostFor. Under today's data (single care-domain trait,
    // 5 the lowest feedCost) the floor is unreachable — see the comment at its definition —
    // so this only pins the discounted value itself, not the floor.
    expect(feedCostFor('common', ['thrifty'], 0)).toBe(4);
  });

  it('charges the discounted amount when feeding a Thrifty dino', () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    // getOrCreateUser seeds STARTER_FOOD (10 ferns); economy.apply is a delta, not a set,
    // so clear it first — otherwise the credit below lands at 110, not 100.
    ctx.db.delete(schema.foodInventory).run();
    ctx.economy.apply('u1', { foods: { ferns: 100 } }, 'test', 0);
    const dino = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', hunger: 10, lastFedAt: 0, hatchedAt: 0,
      traits: ['thrifty'],
    }).returning().get();

    feedDino(ctx, 'u1', dino.id, 'ferns');
    // common feedCost 5, thrifty 0.75 -> 4 (rounded)
    expect(ctx.economy.getFoodInventory('u1').ferns).toBe(96);
  });
});

describe('feedAll', () => {
  let lotId: number;
  beforeEach(() => {
    lotId = ctx.db.insert(schema.lots).values({ userId: 'u1', type: 'paddock', kind: 'herbivore_paddock', name: 'Pen' }).returning().get().id;
  });
  it('feeds hungriest-first and skips escaped dinos', () => {
    const hungry = addDino({ lotId, hunger: 50 });
    const escaped = addDino({ lotId, hunger: 100, lastFedAt: 0, escapedAt: 1 });
    ctx.setNow(H);
    const { fed } = feedAll(ctx, 'u1');
    expect(fed).toContain(hungry.id);
    expect(fed).not.toContain(escaped.id);
    expect(dinoRow(hungry.id).hunger).toBe(100);
  });
  it('feeds as many as affordable, reports the rest skipped', () => {
    ctx.db.delete(schema.foodInventory).where(eq(schema.foodInventory.userId, 'u1')).run();
    ctx.db.insert(schema.foodInventory).values({ userId: 'u1', foodId: 'ferns', qty: 7 }).run();  // two commons need 5 each
    const a = addDino({ lotId, hunger: 50 });
    const b = addDino({ lotId, hunger: 50 });
    ctx.setNow(H);
    const { fed, skipped } = feedAll(ctx, 'u1');
    expect(fed).toHaveLength(1);
    expect(skipped).toHaveLength(1);
    expect(food()).toBe(2);                              // 7 - 5
  });
  it('feedAll picks per-dino diets and reports spend per item', () => {
    ctx.economy.apply('u1', { foods: { fish: 100 } }, 'seed', 0);
    const herb = addDino({ lotId, hunger: 50 });
    const carn = ctx.db.insert(schema.dinos).values({ userId: 'u1', lotId, speciesId: 'dilophosaurus', hunger: 50, lastFedAt: 0, hatchedAt: 0 }).returning().get();
    ctx.setNow(H);
    const { fed, spent } = feedAll(ctx, 'u1');
    expect(fed).toEqual(expect.arrayContaining([herb.id, carn.id]));
    expect(spent.ferns).toBe(5);                               // common herbivore
    expect(spent.fish).toBe(10);                               // uncommon carnivore, feedCost 10
  });
});

describe('rescueDino', () => {
  it('rescues an escaped dino: charges the fee, clears escape, restores ~50% comfort', () => {
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', 0);
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    // triceratops in herb paddock, no decor → fit 0.75; escaped
    const d = ctx.db.insert(schema.dinos).values({ userId: 'u1', lotId: lot.id, speciesId: 'triceratops', hunger: 0, lastFedAt: 0, hatchedAt: 0, escapedAt: 40 * 3_600_000 }).returning().get();
    const cashBefore = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!.cash;
    const res = rescueDino(ctx, 'u1', d.id);
    expect(res.fee).toBe(4 * 60);                        // 4h * common incomePerHr(60) = 240
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!.cash).toBe(cashBefore - 240);
    const row = dinoRow(d.id);
    expect(row.escapedAt).toBeNull();
    // hunger = min(100, round(50/0.75)) = 67 → comfort = 0.67 * 0.75 ≈ 0.5
    expect(row.hunger).toBe(67);
  });
  // The `50 / fit` divisor must stay UNCLAMPED at an enriched fit (spec §14): a better
  // paddock needs LESS hunger to land the dino back at the same ~0.5 comfort, which is
  // the whole reason the restore is a division and not a constant. A Math.min(1, fit)
  // there would silently restore 50 at every rung, and docs/gameplay.md publishes these
  // exact figures. Decor goes on through the real decorateLot, so the stored slug shape
  // is exercised end-to-end rather than hand-assembled.
  const escapedIn = (lotId: number) => ctx.db.insert(schema.dinos).values({
    userId: 'u1', lotId, speciesId: 'triceratops', hunger: 0, lastFedAt: 0, hatchedAt: 0,
    escapedAt: 40 * 3_600_000,
  }).returning().get();

  it('restores 48 hunger at fit 1.05 — two matching decor kinds', () => {
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', 0);
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    decorateLot(ctx, 'u1', lot.id, 'palm_tree');
    decorateLot(ctx, 'u1', lot.id, 'fern');            // two distinct forest kinds → fit 1.05
    const d = escapedIn(lot.id);
    rescueDino(ctx, 'u1', d.id);
    // round(50 / 1.05) = 48 → comfort 0.48 × 1.05 ≈ 0.504, still the ~50% target.
    expect(dinoRow(d.id).hunger).toBe(48);
    expect(dinoRow(d.id).escapedAt).toBeNull();
  });

  it('restores 45 hunger at fit 1.10 — three matching decor kinds', () => {
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', 0);
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    decorateLot(ctx, 'u1', lot.id, 'palm_tree');
    decorateLot(ctx, 'u1', lot.id, 'fern');
    decorateLot(ctx, 'u1', lot.id, 'cycad_grove');     // third distinct forest kind → fit 1.10
    const d = escapedIn(lot.id);
    rescueDino(ctx, 'u1', d.id);
    // round(50 / 1.1) = 45 → comfort 0.45 × 1.1 ≈ 0.495.
    expect(dinoRow(d.id).hunger).toBe(45);
    expect(dinoRow(d.id).escapedAt).toBeNull();
  });

  it('refuses to rescue a dino that has not escaped', () => {
    const d = addDino();
    expect(() => rescueDino(ctx, 'u1', d.id)).toThrow(CareError);
  });
});

type CarePayload = { embeds: EmbedBuilder[]; files?: Array<{ name: string | null }> };
const careReply = (i: { replies: unknown[] }) => i.replies[0] as CarePayload;

describe('care module', () => {
  it('quotes stored meals privately, rejects another player and a changed pantry, then charges the confirmed plan once', async () => {
    const lot = ctx.db.insert(schema.lots).values({ userId: 'u1', type: 'paddock', kind: 'herbivore_paddock', name: 'Pen' }).returning().get();
    const resident = addDino({ lotId: lot.id, hunger: 60 });
    const stored = addDino({ hunger: 20 });
    const quote = async () => {
      const i = fakeCommand({ name: 'feed', sub: 'all', user: 'u1', options: { include_stored: true } });
      await careModule.commands[0].execute(ctx, i.asChatInput());
      const reply = i.replies[0] as { flags: number; content: string; components: { toJSON(): { components: { custom_id: string }[] } }[] };
      expect(i.deferOpts).toContainEqual({ flags: MessageFlags.Ephemeral });
      expect(reply.content).toContain('Extra for stored: 5 Ferns. Total: 10 Ferns');
      return reply.components[0].toJSON().components[0].custom_id;
    };
    const click = async (key: string, user: string) => {
      const b = fakeButton({ customId: key, user });
      await careModule.components[0].execute(ctx, b.asInteraction() as never);
      if (replyText(b.replies[0]).includes('plan has changed')) expect(b.replyKinds).toEqual(['followUp']);
      return replyText(b.replies[0]);
    };
    const snapshot = food();
    const first = await quote();
    expect(food()).toBe(snapshot);
    expect(await click(first, 'other')).toContain('another player');
    expect(food()).toBe(snapshot);
    const extra = addDino({ lotId: lot.id, speciesId: 'compsognathus', hunger: 100 });
    ctx.db.delete(schema.foodInventory).where(eq(schema.foodInventory.foodId, 'fish')).run();
    ctx.setNow(2.4 * H); // Just became hungry, but there is no fish; only the displayed skipped count changes.
    expect(await click(first, 'u1')).toContain('plan has changed');
    ctx.db.delete(schema.dinos).where(eq(schema.dinos.id, extra.id)).run();
    ctx.db.update(schema.foodInventory).set({ qty: 5 }).where(eq(schema.foodInventory.foodId, 'ferns')).run();
    expect(await click(first, 'u1')).toContain('plan has changed');
    expect(food()).toBe(5);
    expect(dinoRow(resident.id).hunger).toBe(60);
    expect(dinoRow(stored.id).hunger).toBe(20);
    ctx.economy.apply('u1', { foods: { ferns: 5 } }, 'fixture', ctx.now());
    const key = await quote();
    expect(await click(key, 'u1')).toContain('Fed 2 dinosaurs');
    expect(await click(key, 'u1')).toContain('plan has changed');
    expect(food()).toBe(0);
    expect(dinoRow(stored.id).hunger).toBe(100);
    expect(dinoRow(resident.id).hunger).toBe(100);
  });
  it('reports a bulk error once in the private response', async () => {
    ctx.economy.getFoodInventory = () => { throw new CareError('private fixture detail'); };
    const i = fakeCommand({ name: 'feed', sub: 'all', user: 'u1' });
    await careModule.commands[0].execute(ctx, i.asChatInput());
    expect(i.deferOpts).toEqual([{ flags: MessageFlags.Ephemeral }]);
    expect(i.replies).toEqual([{ content: 'private fixture detail' }]);
  });

  it('explains how to restock when a stored-meal preview cannot feed anyone', async () => {
    addDino({ hunger: 40, nickname: 'Fern' });
    ctx.db.delete(schema.foodInventory).run();
    const i = fakeCommand({ name: 'feed', sub: 'all', user: 'u1', options: { include_stored: true } });
    await careModule.commands[0].execute(ctx, i.asChatInput());
    expect(i.replies[0]).toMatchObject({ components: [] });
    expect(replyText(i.replies[0])).toContain('/shop food');
    expect(replyText(i.replies[0])).toContain('Fern');
  });

  it('a confirmation cannot feed a resident twice when food remains and hunger resumes', () => {
    const lot = ctx.db.insert(schema.lots).values({ userId: 'u1', type: 'paddock', kind: 'herbivore_paddock', name: 'Pen' }).returning().get();
    const resident = addDino({ lotId: lot.id, hunger: 40, lastFedAt: ctx.now() });
    const quote = previewStoredMeals(ctx, 'u1');
    feedAll(ctx, 'u1', quote.key);
    const after = food();
    const lastFed = dinoRow(resident.id).lastFedAt;
    ctx.setNow(ctx.now() + 2.4 * H);
    expect(previewStoredMeals(ctx, 'u1').fed).toBe(1);
    expect(() => feedAll(ctx, 'u1', quote.key)).toThrow('plan has changed');
    expect(food()).toBe(after);
    expect(dinoRow(resident.id).lastFedAt).toBe(lastFed);
  });

  it('stores a single mixed-diet receipt, protects listed stock and grants care progress for each meal', () => {
    const lot = ctx.db.insert(schema.lots).values({ userId: 'u1', type: 'paddock', kind: 'herbivore_paddock', name: 'Pen' }).returning().get();
    addDino({ lotId: lot.id, hunger: 30 });
    addDino({ speciesId: 'compsognathus', hunger: 40 });
    ctx.economy.apply('u1', { foods: { fish: 7 } }, 'fixture', ctx.now());
    ctx.db.update(schema.foodInventory).set({ listedQty: 17 }).where(eq(schema.foodInventory.foodId, 'fish')).run();
    const before = ctx.db.select().from(schema.txLog).all().length;
    const plan = previewStoredMeals(ctx, 'u1');
    expect(feedAll(ctx, 'u1', plan.key).fed.length).toBe(2);
    const rows = ctx.db.select().from(schema.txLog).all();
    expect(rows).toHaveLength(before + 1);
    const receipt = rows.at(-1)!;
    expect(receipt.reason).toBe(FEED_BATCH_REASON);
    expect(readFeedBatch(receipt)).toEqual({ housed: 1, stored: 1, foods: { ferns: 5, fish: 5 } });
    expect(movedNothing(receipt)).toBe(false);
    expect(movementOf(receipt)).toContain('1 housed, 1 stored');
    expect(ctx.db.select().from(schema.foodInventory).where(eq(schema.foodInventory.foodId, 'fish')).get())
      .toMatchObject({ qty: 12, listedQty: 12 });
    expect(ctx.db.select().from(schema.userStats).where(eq(schema.userStats.stat, 'dinos_fed')).get()?.value).toBe(2);
    expect(feedAll(ctx, 'u1').fed).toEqual([]);
    expect(ctx.db.select().from(schema.txLog).all().length).toBe(rows.length);
  });

  it('refunds the whole receipt once, keeps both dinosaurs fed and records the operator note', () => {
    addDino({ hunger: 30 });
    addDino({ speciesId: 'compsognathus', hunger: 40 });
    const pantry = () => ctx.economy.getFoodInventory('u1');
    const before = pantry();
    feedAll(ctx, 'u1', previewStoredMeals(ctx, 'u1').key);
    const receipt = ctx.db.select().from(schema.txLog).all().at(-1)!;
    const fed = ctx.db.select().from(schema.dinos).all();
    const stats = ctx.db.select().from(schema.userStats).all();
    // A rolled-back binary tries to write a plain zero-value reversal.
    expect(() => ctx.db.insert(schema.txLog).values({
      userId: 'u1', reason: 'reverse', reversesId: receipt.id, createdAt: ctx.now(),
    }).run()).toThrow('whole-batch refund');
    expect(() => adminReverse(ctx, 'other', receipt.id)).toThrow('different player');
    const refund = adminReverse(ctx, 'u1', receipt.id, 'support request');
    expect(refund.moved).toContain('+5 Ferns');
    expect(refund.balance).toContain('Ferns');
    expect(refund.moved).toContain('+5 Fish');
    expect(refund.balance).toContain('Fish');
    expect(refund.sideEffect).toBe('the dinosaurs stay fed');
    expect(pantry()).toEqual(before);
    expect(ctx.db.select().from(schema.dinos).all()).toEqual(fed);
    expect(ctx.db.select().from(schema.userStats).all()).toEqual(stats);
    const [applied] = ctx.db.select().from(schema.txLog).where(eq(schema.txLog.reversesId, receipt.id)).all();
    expect(applied?.note).toBe('support request');
    expect(ledgerPayload(ctx, 'u1', 1).embeds[0]?.toJSON().description).toContain(refund.moved);
    expect(() => adminReverse(ctx, 'u1', receipt.id)).toThrow('already reversed');
    expect(() => adminReverse(ctx, 'u1', applied!.id)).toThrow('terminal');
    expect(pantry()).toEqual(before);
  });

  it('rolls back every refunded food if the ledger write fails and allows a retry', () => {
    const id = ctx.economy.chargeFeedBatch('u1', { housed: 1, stored: 1, foods: { ferns: 5, fish: 5 } }, ctx.now());
    const afterCharge = ctx.economy.getFoodInventory('u1');
    ctx.db.$client.exec(`CREATE TRIGGER fail_refund BEFORE INSERT ON tx_log
      WHEN NEW.reverses_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'refund fixture'); END`);
    expect(() => adminReverse(ctx, 'u1', id, 'fixture')).toThrow('refund fixture');
    expect(ctx.economy.getFoodInventory('u1')).toEqual(afterCharge);
    expect(ctx.notifications).toEqual([]);
    expect(ctx.db.select().from(schema.txLog).where(eq(schema.txLog.reversesId, id)).all()).toEqual([]);
    ctx.db.$client.exec('DROP TRIGGER fail_refund');
    expect(adminReverse(ctx, 'u1', id).moved).toContain('+5 Ferns');
  });

  it('refuses a corrupt or pre-reset batch receipt without moving food', () => {
    const id = ctx.economy.chargeFeedBatch('u1', { housed: 1, stored: 0, foods: { ferns: 5 } }, ctx.now());
    const stock = food();
    const malformed = { stored: 0, housed: 1, foods: { ferns: 5 }, unrecognized: 'fixture' };
    ctx.db.update(schema.txLog).set({ feedBatch: JSON.stringify(malformed) }).where(eq(schema.txLog.id, id)).run();
    expect(() => adminReverse(ctx, 'u1', id)).toThrow('Invalid Feed All receipt');
    ctx.db.update(schema.txLog).set({ feedBatch: '{}' }).where(eq(schema.txLog.id, id)).run();
    expect(() => adminReverse(ctx, 'u1', id)).toThrow('Invalid Feed All receipt');
    ctx.db.insert(schema.txLog).values({ userId: 'u1', reason: 'admin:reset', createdAt: ctx.now() }).run();
    expect(() => adminReverse(ctx, 'u1', id)).toThrow('predates');
    expect(food()).toBe(stock);
    expect(ctx.db.select().from(schema.txLog).where(eq(schema.txLog.reversesId, id)).all()).toEqual([]);
  });

  it('rolls back a batch receipt, pantry, clocks and progress if a dinosaur update fails', () => {
    const d = addDino({ hunger: 40 });
    const snapshot = () => ({
      pantry: ctx.db.select().from(schema.foodInventory).all(), ledger: ctx.db.select().from(schema.txLog).all(),
      stats: ctx.db.select().from(schema.userStats).all(), park: ctx.db.select().from(schema.users).get(), dino: dinoRow(d.id),
    });
    const before = snapshot();
    const plan = previewStoredMeals(ctx, 'u1');
    ctx.db.$client.exec("CREATE TRIGGER reject_feed BEFORE UPDATE OF hunger ON dinos BEGIN SELECT RAISE(ABORT,'feed fixture'); END");
    expect(() => feedAll(ctx, 'u1', plan.key)).toThrow('feed fixture');
    expect(snapshot()).toEqual(before);
  });

  it('undoes an earlier 500-dinosaur update when a later chunk cannot be fed', () => {
    ctx.economy.apply('u1', { foods: { ferns: 3000 } }, 'fixture', ctx.now());
    const ids = ctx.db.transaction(() => Array.from({ length: 501 }, () => addDino({ hunger: 40 }).id));
    const quote = previewStoredMeals(ctx, 'u1');
    const balance = food();
    const ledgerBefore = ctx.db.select().from(schema.txLog).all().length;
    ctx.db.$client.exec(`CREATE TRIGGER reject_last BEFORE UPDATE OF hunger ON dinos
      WHEN OLD.id = ${ids[500]} AND (SELECT hunger FROM dinos WHERE id = ${ids[0]}) = 100
      BEGIN SELECT RAISE(ABORT, 'later chunk'); END`);
    expect(() => feedAll(ctx, 'u1', quote.key)).toThrow('later chunk');
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.hunger, 40)).all()).toHaveLength(501);
    expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(ledgerBefore);
    expect(food()).toBe(balance);
    expect(ctx.db.select().from(schema.userStats).where(eq(schema.userStats.stat, 'dinos_fed')).all()).toEqual([]);
  });

  it('reserves the last meal for a housed dinosaur before a hungrier stored dinosaur', () => {
    const lot = ctx.db.insert(schema.lots).values({ userId: 'u1', type: 'paddock', kind: 'herbivore_paddock', name: 'Pen' }).returning().get();
    const resident = addDino({ lotId: lot.id, hunger: 80 });
    const stored = addDino({ hunger: 10 });
    ctx.db.update(schema.foodInventory).set({ qty: 5 }).where(eq(schema.foodInventory.foodId, 'ferns')).run();
    const plan = previewStoredMeals(ctx, 'u1');
    expect(plan).toMatchObject({ total: { ferns: 5 }, extra: {}, skipped: 1 });
    const result = feedAll(ctx, 'u1', plan.key);
    expect(result.fed).toEqual([resident.id]);
    expect(result.skipped.map(d => d.id)).toEqual([stored.id]);
    expect(dinoRow(stored.id).hunger).toBe(10);
  });

  it('/feed all feeds hungry dinos via the command, replying with a Care embed', async () => {
    ctx.economy.apply('u1', { cash: 2000 }, 'fixture', ctx.now());
    const lot = buildLot(ctx, 'u1', 'herbivore_paddock');
    const d = addDino({ lotId: lot.id, hunger: 50 });
    ctx.setNow(H);
    const i = fakeCommand({ name: 'feed', sub: 'all', user: 'u1' });
    await careModule.commands[0].execute(ctx, i.asChatInput());
    expect(i.replies).toHaveLength(1);
    expect(dinoRow(d.id).hunger).toBe(100);
    const json = careReply(i).embeds[0].toJSON();
    expect(json.title).toBe('🍖 Care');                    // dw_food fallback — no emoji map in tests
    expect(json.description).toBe('Fed 1 dino(s) (−5 Ferns).');
  });

  it('/feed one replies with a Care embed describing the fed dino', async () => {
    const d = addDino({ hunger: 50, lastFedAt: 0 });
    ctx.setNow(24 * H);
    const i = fakeCommand({ name: 'feed', sub: 'one', user: 'u1', options: { dino: d.id } });
    await careModule.commands[0].execute(ctx, i.asChatInput());
    const json = careReply(i).embeds[0].toJSON();
    expect(json.title).toBe('🍖 Care');
    expect(json.description).toBe('Fed your Triceratops (−5 Ferns).');
  });

  it('identifies a named dinosaur privately through feeding, rescue and the sale preview', async () => {
    const d = addDino({ nickname: 'Willow', hunger: 50 });
    const command = async (name: string, sub?: string) => {
      const i = fakeCommand({ name, sub, user: 'u1', guild: 'g', options: { dino: d.id } });
      await routeInteraction(ctx, testRegistry, i.asInteraction());
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(JSON.stringify(i.replies[0])).toContain('Willow (Triceratops)');
      if (name === 'rescue') expect(JSON.stringify(await confirmRescue(ctx, 'u1', i.replies[0]))).toContain('Willow (Triceratops)');
    };
    for (const name of ['sell', 'rescue', 'feed']) {
      const ac = fakeAutocomplete({ name, sub: name === 'feed' ? 'one' : undefined, user: 'u1',
        focused: { name: 'dino', value: 'willow' } });
      await routeInteraction(ctx, testRegistry, ac.asInteraction());
      expect(JSON.stringify(ac.replies)).toContain('Willow (Triceratops)');
    }
    await command('feed', 'one');
    ctx.db.update(schema.dinos).set({ escapedAt: ctx.now() }).where(eq(schema.dinos.id, d.id)).run();
    await command('rescue');
    await command('sell');
  });

  it('rejects older public care and sale controls without changes and keeps channel reminder results private', async () => {
    const d = addDino({ nickname: 'Willow', hunger: 50 });
    const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = writes();
    for (const customId of [`care:feed:u1:${d.id}`, `sell:confirm:${d.id}`, 'hub:feedall:u1', 'hub:refresh:u1']) {
      const b = fakeButton({ user: 'u1', guild: 'g', ephemeral: false, customId });
      await routeInteraction(ctx, testRegistry, b.asInteraction(), dailyRouterHooks);
      expect(b.replyKinds).toEqual(['reply']);
      expect(b.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(JSON.stringify(b.replies)).not.toContain('Willow');
    }
    expect(writes()).toEqual(before);
    getOrCreateUser(ctx, 'other', 'Other');
    const beforeOther = writes();
    const other = fakeButton({ user: 'other', guild: 'g', customId: `alert:feedall:u1:${parkControlKey(ctx, 'u1')}` });
    await routeInteraction(ctx, testRegistry, other.asInteraction(), dailyRouterHooks);
    expect(other.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(writes()).toEqual(beforeOther);
    const reminder = fakeButton({ user: 'u1', guild: 'g', ephemeral: false, customId: `alert:feedall:u1:${parkControlKey(ctx, 'u1')}` });
    await routeInteraction(ctx, testRegistry, reminder.asInteraction());
    expect(reminder.deferOpts).toEqual([{ kind: 'reply', flags: MessageFlags.Ephemeral }]);
  });

  it('care banner is a care face when no dino is very hungry', async () => {
    addDino({ hunger: 100, lastFedAt: 1 * H });               // fed recently, well under VERY_HUNGRY_MS
    ctx.setNow(1 * H);
    const i = fakeCommand({ name: 'feed', sub: 'all', user: 'u1' });
    await careModule.commands[0].execute(ctx, i.asChatInput());
    const payload = careReply(i);
    // The banner is seeded on the viewer, so the assertion pins the face 'u1' — this
    // fixture's user — resolves to. What is under test is still which BASE is chosen
    // (care vs care_neglect); the -v2 suffix is that base's face for this one player.
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://care-v2.webp');
    expect(payload.files).toHaveLength(1);
    expect(payload.files![0].name).toBe('care-v2.webp');
  });

  it('care banner is care_neglect.webp when a dino has gone unfed past VERY_HUNGRY_MS', async () => {
    const neglected = addDino({ storedHungerAgeMs: 40 * H });
    const fedNow = addDino({ hunger: 50 });     // this one gets fed by the command below
    ctx.setNow(VERY_HUNGRY_MS + 4 * H);
    const i = fakeCommand({ name: 'feed', sub: 'one', user: 'u1', options: { dino: fedNow.id } });
    await careModule.commands[0].execute(ctx, i.asChatInput());
    expect(dinoRow(neglected.id).lastFedAt).toBe(0);           // confirms it really was left behind
    const payload = careReply(i);
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://care_neglect.webp');
    expect(payload.files).toHaveLength(1);
    expect(payload.files![0].name).toBe('care_neglect.webp');
  });

  it('excludes an unstamped escape from the read-only preview and banner', async () => {
    const lot = ctx.db.insert(schema.lots).values({ userId: 'u1', type: 'paddock', kind: 'herbivore_paddock', name: 'Pen' }).returning().get();
    const d = addDino({ lotId: lot.id, hunger: 50 });
    ctx.setNow(200 * H);
    const i = fakeCommand({ name: 'feed', sub: 'all', user: 'u1' });
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    const embed = careReply(i).embeds[0].toJSON();
    expect(embed.image?.url).toBe('attachment://care-v2.webp');
    expect(embed.description).toContain('No hungry housed');
    expect(dinoRow(d.id).escapedAt).toBeNull();
  });

  it('care banner stays a care face when the long-unfed dino has escaped', async () => {
    const escaped = addDino({ storedHungerAgeMs: 40 * H, escapedAt: 1 }); // hungry, but escaped — must not count as neglected
    const fedNow = addDino({ hunger: 50 });                // this one gets fed by the command below
    ctx.setNow(VERY_HUNGRY_MS + 4 * H);
    const i = fakeCommand({ name: 'feed', sub: 'one', user: 'u1', options: { dino: fedNow.id } });
    await careModule.commands[0].execute(ctx, i.asChatInput());
    expect(dinoRow(escaped.id).lastFedAt).toBe(0);              // confirms it really was left unfed
    const payload = careReply(i);
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://care-v2.webp');
    expect(payload.files).toHaveLength(1);
    expect(payload.files![0].name).toBe('care-v2.webp');
  });

  it('/feed one food:<id> passes the explicit pick through (wrong diet is an ephemeral error)', async () => {
    const d = addDino();
    const i = fakeCommand({ name: 'feed', sub: 'one', user: 'u1', options: { dino: d.id, food: 'fish' } });
    await careModule.commands[0].execute(ctx, i.asChatInput());
    const reply = i.replies[0] as { content?: string; flags?: unknown };
    expect(reply.content).toBe("Triceratops is a herbivore — it won't eat Fish.");
    expect(reply.flags).toBeDefined();
  });

  it('/feed one names the food and quotes the shortfall in units, not cash', async () => {
    const d = addDino({ hunger: 60 });
    ctx.db.update(schema.foodInventory).set({ qty: 1 })
      .where(and(eq(schema.foodInventory.userId, 'u1'), eq(schema.foodInventory.foodId, 'ferns'))).run();
    const cmd = careModule.commands.find((c) => c.data.name === 'feed')!;
    // The food is named explicitly: feedDino only pre-checks stock when it AUTO-picks
    // (pickFood), so naming it is what routes the failure through economy.apply and this
    // catch rather than through pickFood's own CareError.
    const i = fakeCommand({ name: 'feed', sub: 'one', user: 'u1', options: { dino: d.id, food: 'ferns' } });
    await cmd.execute(ctx, i.asChatInput());
    // feedCostFor('common', [], 0) is 5 — one world-event multiplier (eventMods(0).feedCost),
    // neutral at 1 on clear_skies. The selected meal would increase fullness.
    expect(replyText(i.replies[0]))
      .toBe('Not enough Ferns — need 5, you have 1 (4 short). Buy more with /shop food.');
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });
});

describe('/rescue execute', () => {
  const rescueCmd = careModule.commands.find((c) => c.data.name === 'rescue')!;
  it('recaptures an escaped dino for the fee, replying with the rescue banner embed', async () => {
    const ctx = makeCtx(); getOrCreateUser(ctx, 'u1', 'u1');
    ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0, escapedAt: 100,
    }).run();
    const dino = ctx.db.select().from(schema.dinos).all()[0];
    const i = fakeCommand({ name: 'rescue', user: 'u1', options: { dino: dino.id } });
    await rescueCmd.execute(ctx, i.asChatInput());
    const payload = await confirmRescue(ctx, 'u1', i.replies[0]) as CarePayload;
    expect(payload.embeds[0].toJSON().description).toContain('Recaptured');
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://rescue.webp');
    expect(payload.files!.map((f) => f.name)).toEqual(['rescue.webp']);
    expect(ctx.db.select().from(schema.dinos).all()[0].escapedAt).toBeNull();
  });
  it('rejects a dino that has not escaped, ephemeral', async () => {
    const ctx = makeCtx(); getOrCreateUser(ctx, 'u1', 'u1');
    ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0,
    }).run();
    const dino = ctx.db.select().from(schema.dinos).all()[0];
    const i = fakeCommand({ name: 'rescue', user: 'u1', options: { dino: dino.id } });
    await rescueCmd.execute(ctx, i.asChatInput());
    expect(replyText(i.replies[0])).toContain('not escaped');
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });
  it('keeps the individual quote usable after collecting the shortfall', async () => {
    const ctx = makeCtx(); getOrCreateUser(ctx, 'u1', 'u1');
    ctx.db.update(schema.users).set({ cash: 90 }).run();
    ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0, escapedAt: 100,
    }).run();
    const dino = ctx.db.select().from(schema.dinos).all()[0];
    const i = fakeCommand({ name: 'rescue', user: 'u1', options: { dino: dino.id } });
    await rescueCmd.execute(ctx, i.asChatInput());
    // RECAPTURE_FEE_HOURS (4) x RARITY.common.incomePerHr (60) = 240 for a Triceratops. The
    // fee is deliberately NOT event-modified — eventMods is imported in care/service.ts only
    // for feedCostFor — so this literal holds on every day, unlike the shop's two-multiplier
    // prices in Task 3 (G1-C).
    expect(replyText(i.replies[0])).toContain('#1 Triceratops');
    expect(replyText(i.replies[0])).toContain('Not enough cash — that recapture costs 240, you have 90 (150 short).');
    ctx.economy.apply('u1', { cash: 150 }, 'test', 0);
    expect(JSON.stringify(await confirmRescue(ctx, 'u1', i.replies[0]))).toContain('Recaptured');
    expect(ctx.db.select().from(schema.users).get()!.cash).toBe(0);
  });
});

describe('/feed one ownership check', () => {
  it('/feed one rejects a dino you do not own', async () => {
    const ctx = makeCtx(); getOrCreateUser(ctx, 'u1', 'u1'); getOrCreateUser(ctx, 'u2', 'u2');
    ctx.db.insert(schema.dinos).values({
      userId: 'u2', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0,
    }).run();
    const dino = ctx.db.select().from(schema.dinos).all()[0];
    const cmd = careModule.commands.find((c) => c.data.name === 'feed')!;
    const i = fakeCommand({ name: 'feed', sub: 'one', user: 'u1', options: { dino: dino.id } });
    await cmd.execute(ctx, i.asChatInput());
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    expect(replyText(i.replies[0])).toContain('own');
  });
});
