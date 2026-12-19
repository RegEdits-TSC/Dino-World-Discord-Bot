import { describe, expect, it } from 'vitest';
import { MessageFlags } from 'discord.js';
import { fakeButton, fakeCommand, makeCtx, testRegistry } from './harness.js';
import { routeInteraction } from '../src/core/router.js';
import { schema } from '../src/core/db/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { adminGive, adminFastForward, adminReset, adminReverse } from '../src/modules/admin/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { allSpecies } from '../src/data/species/index.js';
import { STATS } from '../src/core/stats.js';
import { pruneOwnerHistory } from '../src/modules/admin/history.js';
import { DAY_MS } from '../src/core/clock.js';

function park() {
  const ctx = makeCtx({ nowMs: 1_000 });
  getOrCreateUser(ctx, 'park1', 'Private name');
  return ctx;
}

type Fixture = ReturnType<typeof park>;
function records(ctx: Fixture) {
  return ctx.db.select().from(schema.ownerActions).all();
}

function idOf(message: unknown, label: string) {
  const card = message as { components: Array<{ toJSON(): { components: { custom_id: string; label: string }[] } }> };
  return card.components[0].toJSON().components.find(button => button.label === label)!.custom_id;
}

async function inspect(ctx: Fixture) {
  const req = fakeCommand({ name: 'admin', sub: 'inspect', user: 'owner', options: { user: 'park1' } });
  await routeInteraction(ctx, testRegistry, req.asInteraction());
  expect(req.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  return idOf(req.replies[0], 'History');
}

async function click(ctx: Fixture, customId: string, user = 'owner', ephemeral = true) {
  const button = fakeButton({ user, customId, ephemeral });
  await routeInteraction(ctx, testRegistry, button.asInteraction());
  return button;
}

describe('private owner action history', () => {
  it('records each grant once even without a financial row', () => {
    const ctx = park();
    adminGive(ctx, 'park1', { eggRarity: 'common' });
    expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
    adminGive(ctx, 'park1', { cash: 250, eggRarity: 'rare', shards: 2, dinoSpecies: 'triceratops' });
    expect(records(ctx)).toMatchObject([
      { userId: 'park1', role: 'owner', action: 'give', createdAt: 1_000, changes: { 'Egg common': [0, 1] } },
      { action: 'give', changes: { 'Egg rare': [0, 1], 'Dinosaur triceratops': [0, 1], Cash: [500, 750], Shards: [0, 2] } },
    ]);
    expect(ctx.notifications).toHaveLength(0);
  });

  it('opens privately, pages same-time events and rejects non-owners and public copies', async () => {
    const ctx = park();
    adminGive(ctx, 'park1', { eggRarity: 'common' });
    adminGive(ctx, 'park1', { cash: 250 });
    const history = await inspect(ctx);
    const first = await click(ctx, history);
    expect(first.replies[0]).toMatchObject({ content: expect.stringContaining('Cash 500 → 750') });
    const older = idOf(first.replies[0], 'Older');
    const next = await click(ctx, older);
    expect(next.replies[0]).toMatchObject({ content: expect.stringContaining('Egg common 0 → 1') });
    expect((await click(ctx, idOf(next.replies[0], 'Newer'))).replies[0]).toEqual(first.replies[0]);
    for (const invalid of [await click(ctx, history, 'other'), await click(ctx, older, 'owner', false),
      await click(ctx, 'admin:history'), await click(ctx, history + ':extra')]) {
      expect(invalid.replies).toEqual([]);
    }
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(1);
  });

  it('keeps only grouped totals through reset and no names, item copies or notes', () => {
    const ctx = park();
    for (let i = 0; i < 2; i++) adminGive(ctx, 'park1', { dinoSpecies: 'triceratops', eggRarity: 'rare' });
    ctx.db.insert(schema.lots).values({ userId: 'park1', type: 'paddock', kind: 'herbivore_paddock', name: 'Secret lot' }).run();
    ctx.db.update(schema.dinos).set({ nickname: 'Secret nickname' }).run();
    ctx.db.update(schema.users).set({ landmarkTier: 2 }).run();
    adminGive(ctx, 'park1', { cash: 88 });
    adminReset(ctx, 'park1');
    expect(records(ctx)).toHaveLength(4);
    expect(records(ctx).at(-1)).toMatchObject({ action: 'reset', changes: {
      Cash: [588, 500], 'Dinosaur triceratops': [2, 0], 'Egg rare': [2, 0], 'Lot herbivore_paddock': [1, 0],
      'Species discovered': [1, 0], 'Landmark tier': [2, 0],
    } });
    expect(JSON.stringify(records(ctx))).not.toMatch(/nickname|Secret|Private name|operatorId|itemId|dinoId|eggId|trait/i);
  });

  it('counts saved squad choices and tour shares without keeping their identifiers', () => {
    const ctx = park();
    // A saved choice may outlive the dinosaur. This is not a battle-ready roster.
    ctx.db.update(schema.users).set({ duelSquad: [87432] }).run();
    for (const guildId of ['guildA', 'guildB']) {
      ctx.db.insert(schema.parkTourShares).values({ userId: 'park1', guildId, grantId: 'share' + guildId }).run();
    }
    adminReset(ctx, 'park1');
    expect(records(ctx)[0].changes).toMatchObject({
      'Saved duel picks': [1, 0], 'Tour shares': [2, 0],
    });
    expect(JSON.stringify(records(ctx))).not.toMatch(/87432|guild/i);
  });

  it('reports the three permanent clocks advanced even in an empty park', () => {
    const ctx = park();
    const before = ctx.db.select().from(schema.users).get()!;
    adminFastForward(ctx, 'park1', 2);
    const after = ctx.db.select().from(schema.users).get()!;
    for (const key of ['lastCollectAt', 'shardsWindowStart', 'energyUpdatedAt'] as const) {
      expect(before[key] - after[key]).toBe(7_200_000);
    }
    expect(records(ctx)[0].changes).toMatchObject({
      'Hours advanced': 2, 'Collection clocks shifted': 1, 'Shard windows shifted': 1, 'Energy clocks shifted': 1,
    });
  });

  it('keeps park-wide upgrade progress and counts pending work without retaining timer details', () => {
    const ctx = park();
    for (const level of [2, 5]) ctx.db.insert(schema.lots).values({
      userId: 'park1', type: 'paddock', name: 'Private', kind: 'herbivore_paddock', level,
    }).run();
    for (const [userId, handledAt] of [['park1', null], ['park1', 500], ['other', null]] as const) {
      ctx.db.insert(schema.timers).values({ userId, handledAt, kind: 'egg_hatch', refId: 87432,
        originGuildId: 'Private guild', firesAt: 2_000 }).run();
    }
    adminReset(ctx, 'park1');
    expect(records(ctx)[0].changes).toMatchObject({
      'Lot herbivore_paddock': [2, 0], 'Built lot upgrades': [5, 0], 'Pending timers': [1, 0],
    });
    expect(JSON.stringify(records(ctx))).not.toMatch(/Private|87432|other|egg_hatch/);
  });

  it.each([null, -1, 0, 1])('reports active daily credit gates without retaining marker dates (%s)', offset => {
    const ctx = park();
    ctx.config.modules.daily = true;
    const day = 20_123;
    ctx.setNow(day * DAY_MS + 1000);
    ctx.db.update(schema.users).set({
      lastShopCreditDay: offset === null ? null : day + offset,
      lastCollectionCreditDay: offset === null ? day : day - 1,
    }).run();
    adminReset(ctx, 'park1');
    const changes = records(ctx)[0].changes;
    expect(changes['Shop credit lock']).toEqual(offset !== null && offset >= 0 ? [1, 0] : undefined);
    expect(changes['Collection credit lock']).toEqual(offset === null ? [1, 0] : undefined);
    expect(JSON.stringify(changes)).not.toMatch(/2012[234]/);
  });

  it('clears both daily markers without reporting active locks while Daily is paused', () => {
    const ctx = park();
    ctx.config.modules.daily = false;
    ctx.db.update(schema.users).set({ lastShopCreditDay: 0, lastCollectionCreditDay: 0 }).run();
    adminReset(ctx, 'park1');
    const changes = records(ctx)[0].changes;
    expect(changes).not.toHaveProperty('Shop credit lock');
    expect(changes).not.toHaveProperty('Collection credit lock');
    expect(ctx.db.select().from(schema.users).get()).toMatchObject({
      lastShopCreditDay: null, lastCollectionCreditDay: null,
    });
  });

  it('links an actual reversal once and keeps the reason out of history', () => {
    const ctx = park();
    adminGive(ctx, 'park1', { cash: 250 });
    const charge = ctx.db.select().from(schema.txLog).get()!;
    adminReverse(ctx, 'park1', charge.id, 'Confidential reason');
    expect(() => adminReverse(ctx, 'park1', charge.id)).toThrow();
    expect(records(ctx)).toHaveLength(2);
    expect(records(ctx)[1]).toMatchObject({ action: 'reverse', changes: {
      Cash: [750, 500], 'Original transaction': charge.id, 'Reversal transaction': charge.id + 1,
    } });
    expect(JSON.stringify(records(ctx))).not.toContain('Confidential');
    expect(ctx.notifications).toHaveLength(1);
  });

  it('does not shift the history clock or reveal counterpart identities', () => {
    const ctx = park();
    getOrCreateUser(ctx, 'otherPark', 'Other');
    ctx.db.insert(schema.duels).values({ challengerId: 'otherPark', defenderId: 'park1',
      mode: 'ghost', result: 'win', eloDelta: 5, createdAt: 500 }).run();
    adminGive(ctx, 'park1', { food: { foodId: 'goat', qty: 3 } });
    ctx.setNow(2_000);
    adminFastForward(ctx, 'park1', 72);
    expect(records(ctx)).toMatchObject([{ createdAt: 1_000 }, { createdAt: 2_000, action: 'fast-forward',
      changes: { 'Hours advanced': 72, 'Duel times shifted': 1, 'Pending offers shifted': 0 } }]);
    expect(JSON.stringify(records(ctx))).not.toContain('otherPark');
  });

  it('distinguishes a never-claimed quest clock and keeps chest dates only as a count', () => {
    const ctx = park();
    adminFastForward(ctx, 'park1', 1);
    ctx.db.update(schema.users).set({ lastQuestClaimAt: 5_000_000 }).run();
    adminFastForward(ctx, 'park1', 1);
    expect(records(ctx).map(row => row.changes['Quest claim clocks shifted'])).toEqual([0, 1]);
    for (const dayKey of ['2026-12-01', '2026-12-02']) {
      ctx.db.insert(schema.questChestDates).values({ userId: 'park1', dayKey }).run();
    }
    ctx.db.insert(schema.dailyQuests).values([
      { userId: 'park1', slot: -1, dayKey: '2026-12-01', questId: '__empty', baseline: 0, target: 0 },
      { userId: 'park1', slot: 0, dayKey: '2026-12-02', questId: 'collect_cash', baseline: 0, target: 10, claimedAt: 1 },
    ]).run();
    adminReset(ctx, 'park1');
    expect(records(ctx).at(-1)?.changes).toMatchObject({
      'Saved chest dates': [2, 0], 'Daily quests': [1, 0], 'Claimed daily quests': [1, 0],
    });
    expect(JSON.stringify(records(ctx))).not.toContain('2026-12-');
  });

  it('counts only the optional clocks that really moved without saving the timestamps', () => {
    const ctx = park();
    adminGive(ctx, 'park1', { dinoSpecies: 'triceratops', eggRarity: 'rare' });
    ctx.db.update(schema.users).set({ incomeSettledAt: null, legacyIncomeUntil: null, incomeWindowStart: null }).run();
    ctx.db.update(schema.eggs).set({ incubationStartedAt: 123456789, hatchesAt: null }).run();
    adminFastForward(ctx, 'park1', 1);
    ctx.db.update(schema.users).set({ incomeSettledAt: 123456789, legacyIncomeUntil: 123456789,
      incomeWindowStart: 123456789 }).run();
    ctx.db.update(schema.dinos).set({ escapedAt: 123456789 }).run();
    ctx.db.update(schema.eggs).set({ hatchesAt: 123456789 }).run();
    adminFastForward(ctx, 'park1', 1);
    const shifts = records(ctx).filter(row => row.action === 'fast-forward').sort((a, b) => a.id - b.id);
    expect(shifts).toHaveLength(2);
    for (const [n, entry] of shifts.entries()) {
      expect(entry.changes).toMatchObject({
        'Dinosaur clocks': 1, Incubations: 1, 'Quest claim clocks shifted': 0,
        'Income settlements shifted': n, 'Legacy deadlines shifted': n, 'Income windows shifted': n,
        'Previous escapes shifted': n, 'Hatch deadlines shifted': n,
      });
      expect(JSON.stringify(entry)).not.toContain('123456789');
    }
  });

  it('hides at exactly 30 days before cleanup and deletes only expired rows', async () => {
    const ctx = park();
    adminGive(ctx, 'park1', { cash: 42 });
    const saved = await inspect(ctx);
    ctx.setNow(1_000 + 30 * DAY_MS - 1);
    expect((await click(ctx, saved)).replies[0]).toMatchObject({ content: expect.stringContaining('Cash 500 → 542') });
    adminGive(ctx, 'park1', { cash: 2 });
    ctx.setNow(ctx.now() + 1);
    expect((await click(ctx, saved)).replies[0]).toMatchObject({ content: expect.stringContaining('no longer') });
    expect(records(ctx)).toHaveLength(2);
    pruneOwnerHistory(ctx);
    expect(records(ctx)).toMatchObject([{ changes: { Cash: [542, 544] } }]);
  });

  it('erases on account deletion and never reuses the old button for a new account', async () => {
    const ctx = park();
    adminGive(ctx, 'park1', { cash: 3 });
    const saved = await inspect(ctx);
    const token = beginDeletion(ctx, 'park1')!;
    expect(resolveDeletion(ctx, 'park1', token, true)).toBe('deleted');
    expect(records(ctx)).toEqual([]);
    getOrCreateUser(ctx, 'park1', 'New');
    adminGive(ctx, 'park1', { cash: 9 });
    expect((await click(ctx, saved)).replies[0]).toMatchObject({ content: expect.stringContaining('no longer') });
  });

  it('rolls back the owner mutation when its evidence cannot be recorded', () => {
    const ctx = park();
    adminGive(ctx, 'park1', { cash: 10, eggRarity: 'common' });
    const read = () => [records(ctx), ctx.db.select().from(schema.users).all(), ctx.db.select().from(schema.eggs).all(),
      ctx.db.select().from(schema.txLog).all()];
    const start = read();
    ctx.db.$client.exec("CREATE TRIGGER offline BEFORE INSERT ON owner_actions BEGIN SELECT RAISE(ABORT,'full'); END");
    const tx = ctx.db.select().from(schema.txLog).get()!;
    for (const run of [
      () => adminGive(ctx, 'park1', { eggRarity: 'rare', cash: 2 }), () => adminReset(ctx, 'park1'),
      () => adminFastForward(ctx, 'park1', 1), () => adminReverse(ctx, 'park1', tx.id, 'No delivery'),
    ]) {
      expect(run).toThrow();
      expect(read()).toEqual(start);
    }
    expect(ctx.notifications).toEqual([]);
  });

  it('preserves shard allowance use and counters while collapsing unknown legacy keys', async () => {
    const ctx = park();
    ctx.db.update(schema.users).set({ shardsWindowEarned: 37 }).run();
    for (const stat of ['dinos_fed', 'Private stat']) {
      ctx.db.insert(schema.userStats).values({ userId: 'park1', stat, value: 29 }).run();
    }
    for (const kind of ['Private lot', 'constructor']) {
      ctx.db.insert(schema.lots).values({ userId: 'park1', type: 'facility', kind, name: 'Private' }).run();
    }
    ctx.db.insert(schema.foodInventory).values({ userId: 'park1', foodId: 'Private food', qty: 5 }).run();
    adminReset(ctx, 'park1');
    expect(records(ctx)[0].changes).toMatchObject({
      'Sale shards earned this window': [37, 0], 'Lifetime dinos_fed': [29, 0], 'Lifetime Unknown': [29, 0],
      'Lot Unknown': [2, 0], 'Food Unknown': [5, 0],
    });
    expect(JSON.stringify(records(ctx))).not.toMatch(/Private|constructor/);
    expect(JSON.stringify((await click(ctx, await inspect(ctx))).replies)).not.toMatch(/Private|constructor/);
  });

  it('shows every part of a large reset without overflowing a Discord message', async () => {
    const ctx = park();
    for (const species of allSpecies()) ctx.db.insert(schema.dinos).values({
      userId: 'park1', speciesId: species.id, hatchedAt: 1, lastFedAt: 1,
    }).run();
    for (const stat of Object.keys(STATS)) {
      ctx.db.insert(schema.userStats).values({ userId: 'park1', stat, value: 1000 }).run();
    }
    adminReset(ctx, 'park1');
    let action = await inspect(ctx);
    let pages = 0;
    let text = '';
    while (action && ++pages < 10) {
      const card = (await click(ctx, action)).replies[0] as { content: string };
      expect(card.content.length).toBeLessThanOrEqual(2_000);
      text += card.content.split('\n').slice(2).join('\n');
      action = JSON.stringify(card).includes('Next part') ? idOf(card, 'Next part') : '';
    }
    expect(pages).toBeGreaterThan(1);
    for (const species of allSpecies()) expect(text).toContain('Dinosaur ' + species.id + ' 1 → 0');
    for (const stat of Object.keys(STATS)) expect(text).toContain('Lifetime ' + stat + ' 1000 → 0');
  });
});
