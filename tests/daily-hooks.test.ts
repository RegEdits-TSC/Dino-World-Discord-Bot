import { QUESTS } from '../src/data/quests.js';
import { adminReset } from '../src/modules/admin/service.js';
import { describe, it, expect, vi } from 'vitest';
import { SlashCommandBuilder } from 'discord.js';
import { eq } from 'drizzle-orm';
import { routeInteraction } from '../src/core/router.js';
import { ModuleRegistry } from '../src/core/modules.js';
import type { CommandDef, ComponentDef } from '../src/core/modules.js';
import { makeDailyCtx as makeTestCtx, newFoodOrder, fakeCommand, fakeButton, fakeAutocomplete, replyText, testRegistry } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { dayKeyUTC } from '../src/core/clock.js';
import { runFight } from '../src/modules/battles/service.js';
import { sellDino } from '../src/modules/shop/shards.js';
import { incubateEgg } from '../src/modules/hatchery/service.js';
import { buyFood } from '../src/modules/shop/service.js';
import { track } from '../src/core/stats.js';
import { getOrCreateUser, openParkFromHub } from '../src/modules/park/service.js';
import { rollDailyQuests, questProgress } from '../src/modules/daily/service.js';
import { rollSeason, seasonBadges, seasonPoints } from '../src/modules/daily/season.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';

function makeCtx(options?: Parameters<typeof makeTestCtx>[0]) {
  const ctx = makeTestCtx(options);
  Object.assign(ctx.config.modules, { expeditions: true, hatchery: true });
  return ctx;
}

function sc(name: string) {
  return new SlashCommandBuilder().setName(name).setDescription('x');
}

function regWith(commands: CommandDef[], components: ComponentDef[] = []): ModuleRegistry {
  return new ModuleRegistry([{ name: 'm', commands, components }], { m: true });
}

// Directly insert a daily_quests row for today, bypassing rollDailyQuests entirely.
// This is how most cases below control exactly which quest is "on the board" and
// what its target is, without depending on the random per-user/day board — the
// pre/post-roll timing tests below are the only two that need the real roll.
function seedRow(ctx: ReturnType<typeof makeCtx>, userId: string, slot: number, questId: string, baseline: number, target: number) {
  return ctx.db.insert(schema.dailyQuests)
    .values({ userId, dayKey: dayKeyUTC(ctx.now()), slot, questId, issuedDefinition: QUESTS.find(q => q.id === questId)!, baseline, target })
    .returning().get();
}

// The board rolled for a user/day is a deterministic hash of `${userId}:${dayKey}`
// (see rollDailyQuests in src/modules/daily/service.ts, hashSeed in src/core/rolls.ts)
// — there's no public way to force a specific quest onto it. To test the pre/post-dispatch roll TIMING
// (not just that rows appear), find a userId whose day-0 board actually happens to
// include an 'eggs_hatched' quest (hatch_1 or hatch_3), the stat every synthetic
// command below tracks.
function findHatchSeedUser(): string {
  for (let n = 0; n < 300; n++) {
    const uid = `seed-${n}`;
    const probe = makeCtx();
    probe.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    rollDailyQuests(probe, uid);
    const rows = probe.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, uid)).all();
    probe.db.$client.close();
    if (rows.some((r) => r.questId === 'hatch_1' || r.questId === 'hatch_3')) return uid;
  }
  throw new Error('no seed found with an eggs_hatched quest in range');
}

const HATCH_SEED_USER = findHatchSeedUser();

const playCmd: CommandDef = {
  data: sc('play'),
  async execute(ctx, i) { track(ctx, i.user.id, 'eggs_hatched', 1); await i.reply('ok'); },
};
const noreplyCmd: CommandDef = {
  data: sc('noreply'),
  async execute(ctx, i) { track(ctx, i.user.id, 'eggs_hatched', 1); },
};
const newUserCmd: CommandDef = {
  data: sc('newuser'),
  async execute(ctx, i) {
    getOrCreateUser(ctx, i.user.id, i.user.displayName);
    track(ctx, i.user.id, 'eggs_hatched', 1);
    await i.reply('ok');
  },
};
const playBothCmd: CommandDef = {
  data: sc('playboth'),
  async execute(ctx, i) {
    track(ctx, i.user.id, 'battles_fought', 1);
    track(ctx, i.user.id, 'battles_won', 1);
    await i.reply('ok');
  },
};
// Same NAME as the real /daily command, but a synthetic module the harness's real
// builder registry doesn't know about — pins that the hint exemption keys off the
// dispatched command's name, not off which module actually owns it.
const dailySyntheticCmd: CommandDef = {
  data: sc('daily'),
  async execute(ctx, i) { track(ctx, i.user.id, 'eggs_hatched', 1); await i.reply('ok'); },
};
// Same NAME as the real /hub command, but a synthetic module — pins that the hint
// exemption keys off the dispatched command's name, not off which module owns it.
const hubSyntheticCmd: CommandDef = {
  data: sc('hub'),
  async execute(ctx, i, prepareAction) {
    ctx.db.transaction(() => track(prepareAction!(), i.user.id, 'eggs_hatched', 1), { behavior: 'immediate' });
    await i.reply('ok');
  },
};

describe('dailyRouterHooks', () => {
  it('pre-dispatch roll counts the days first action toward its own quest', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: HATCH_SEED_USER, lastCollectAt: 0, createdAt: 0 }).run();
    const registry = regWith([playCmd]);
    await routeInteraction(ctx, registry, fakeCommand({ name: 'play', user: HATCH_SEED_USER }).asInteraction(), dailyRouterHooks);

    const rows = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, HATCH_SEED_USER)).all();
    expect(rows.length).toBeGreaterThan(0);
    const hatchView = questProgress(ctx, HATCH_SEED_USER).find((v) => v.def.stat === 'eggs_hatched');
    expect(hatchView).toBeDefined();
    // Roll happened BEFORE dispatch: baseline snapshotted the stat at 0, so the
    // command's own track() counts toward the quest it just rolled.
    expect(hatchView!.row.baseline).toBe(0);
    expect(hatchView!.progress).toBe(1);
  });

  it('counts a brand-new park’s first eligible action toward its opening quest', async () => {
    const ctx = makeCtx();
    // Deliberately no users row yet — the pre-dispatch roll must no-op.
    const registry = regWith([newUserCmd]);
    await routeInteraction(ctx, registry, fakeCommand({ name: 'newuser', user: HATCH_SEED_USER }).asInteraction(), dailyRouterHooks);

    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, HATCH_SEED_USER)).all()).toHaveLength(1);
    const rows = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, HATCH_SEED_USER)).all();
    expect(rows.length).toBeGreaterThan(0);
    const hatchView = questProgress(ctx, HATCH_SEED_USER).find((v) => v.def.stat === 'eggs_hatched');
    expect(hatchView).toBeDefined();
    expect(hatchView!.row.baseline).toBe(0);
    expect(hatchView!.progress).toBe(1);
  });

  it('counts a first real food order at a season boundary and leaves spectator and target credit alone', async () => {
    const ctx = makeCtx({ nowMs: 30 * 86_400_000 });
    ctx.config.modules.daily = true;
    const targetOnly: CommandDef = {
      data: sc('targetonly'),
      async execute(c, i) { getOrCreateUser(c, 'other', 'Other'); await i.reply('ok'); },
    };
    await routeInteraction(ctx, regWith([targetOnly]), fakeCommand({ name: 'targetonly', user: 'new' }).asInteraction(), dailyRouterHooks);
    expect(ctx.db.select().from(schema.users).all().map(u => u.discordId)).toEqual(['other']);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);

    await routeInteraction(ctx, testRegistry, fakeCommand({ name: 'hub', user: 'new' }).asInteraction(), dailyRouterHooks);
    await routeInteraction(ctx, testRegistry, fakeCommand({ name: 'hub', user: 'other' }).asInteraction(), dailyRouterHooks);
    for (const [user, points] of [['new', 1], ['new', 1], ['other', 1]] as const) {
      const cmd = fakeCommand({ name: 'shop', sub: 'food', user, options: { item: 'ferns', units: 2 } });
      await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
      expect(seasonPoints(ctx, user)).toBe(points);
    }
  });

  it.each([['park', 'view', 'user'], ['duel', 'record', 'player']])('keeps a first %s spectator lookup passive', async (name, sub, option) => {
    const ctx = makeCtx();
    const visit = fakeCommand({ name, sub, user: 'viewer', options: { [option]: 'missing' } });
    await routeInteraction(ctx, testRegistry, visit.asInteraction(), dailyRouterHooks);
    expect(replyText(visit.replies[0])).toContain(name === 'park' ? 'no shared showcase' : 'That player has no park yet.');
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
  });

  it('establishes the new period before a delayed first progress write', async () => {
    const boundary = 30 * 86_400_000;
    const ctx = makeCtx({ nowMs: boundary - 1 });
    ctx.config.modules.daily = true;
    const delayed: CommandDef = {
      data: sc('delayed'),
      async execute(c, i) {
        openParkFromHub(c, i.user.id, i.user.displayName, boundary - 1);
        ctx.setNow(boundary);
        buyFood(c, i.user.id, 'ferns', 1, newFoodOrder(c));
        await i.reply('ok');
      },
    };
    await routeInteraction(ctx, regWith([delayed]), fakeCommand({ name: 'delayed', user: 'new' }).asInteraction(), dailyRouterHooks);
    expect(seasonPoints(ctx, 'new')).toBe(1);
    const rows = ctx.db.select().from(schema.seasonProgress).all();
    expect(rows.map(r => r.seasonIndex).sort()).toEqual([0, 1]);
    expect(rows.every(r => r.baselines.shop_purchases === 0)).toBe(true);
  });

  it('prepares a new day from the inventory before an incubation or sale', () => {
    const ctx = makeCtx({ nowMs: 86_400_000 });
    getOrCreateUser(ctx, 'p', 'P');
    const egg = ctx.db.insert(schema.eggs).values({ userId: 'p', source: 'shop', rarity: 'common', obtainedAt: 0 }).returning().get();
    const dino = ctx.db.insert(schema.dinos).values({ userId: 'p', speciesId: 'triceratops', hatchedAt: 0, lastFedAt: 0 }).returning().get();
    let reads = 0;
    ctx.preparePlayerProgress = (at, id) => {
      expect(at.now()).toBe(86_400_000);
      expect(at.db.$client.inTransaction).toBe(true);
      expect(id).toBe('p');
      if (reads === 0) expect(at.db.select().from(schema.eggs).where(eq(schema.eggs.id, egg.id)).get()?.incubationStartedAt).toBeNull();
      else expect(at.db.select().from(schema.dinos).where(eq(schema.dinos.id, dino.id)).get()).toBeDefined();
      reads++;
    };
    incubateEgg(ctx, 'p', egg.id, null);
    sellDino(ctx, 'p', dino.id);
    expect(reads).toBe(2);
  });

  it('draws the next UTC board before recording a first battle', () => {
    const ctx = makeCtx({ nowMs: 86_400_000 - 1 });
    Object.assign(ctx.config.modules, { battles: true, expeditions: false, hatchery: false });
    getOrCreateUser(ctx, 'p', 'P');
    const prepared = dailyRouterHooks.preDispatch!(ctx, 'p')!;
    const dino = ctx.db.insert(schema.dinos).values({ userId: 'p', speciesId: 'tyrannosaurus', hatchedAt: 0,
      lastFedAt: ctx.now(), hunger: 100, battleXp: 999999 }).returning().get();
    ctx.setNow(86_400_000);
    let first = true;
    runFight({ ...prepared, preparePlayerProgress(at, id) {
      if (first) {
        expect(at.now()).toBe(86_400_000);
        expect(at.db.select().from(schema.battleProgress).all()).toEqual([]);
        prepared.preparePlayerProgress?.(at, id);
        const drawn = at.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, id)).all();
        expect(drawn.length).toBeGreaterThan(0);
        expect(drawn.every(row => row.dayKey === dayKeyUTC(at.now()))).toBe(true);
        expect(at.db.select().from(schema.battleProgress).all()).toEqual([]);
        first = false;
        return;
      }
      prepared.preparePlayerProgress?.(at, id);
    } }, 'p', 'coastal_dig_1', [dino.id]);
    expect(first).toBe(false);
    const board = ctx.db.select().from(schema.dailyQuests).all();
    expect(board.length).toBeGreaterThan(0);
    expect(board.map(row => row.questId)).toEqual(['__empty_board']);
    expect(board[0].dayKey).toBe(dayKeyUTC(86_400_000));
    expect(ctx.db.select().from(schema.battleProgress).all()).toHaveLength(1);
  });

  it('credits the first fight of the new day for a park that already unlocked battle quests', () => {
    const boundary = 86_400_000;
    const ctx = makeCtx({ nowMs: boundary - 1 });
    Object.assign(ctx.config.modules, { battles: true, expeditions: false, hatchery: false });
    getOrCreateUser(ctx, 'p', 'P');
    const dino = ctx.db.insert(schema.dinos).values({ userId: 'p', speciesId: 'tyrannosaurus', hatchedAt: 0,
      lastFedAt: ctx.now(), hunger: 100, battleXp: 999999 }).returning().get();
    runFight(ctx, 'p', 'coastal_dig_1', [dino.id]);
    const prepared = dailyRouterHooks.preDispatch!(ctx, 'p')!;
    ctx.setNow(boundary);
    runFight(prepared, 'p', 'coastal_dig_1', [dino.id]);
    const fight = questProgress(ctx, 'p').find(q => q.def.stat === 'battles_fought');
    expect(fight).toMatchObject({ row: { dayKey: dayKeyUTC(boundary), baseline: 1 }, progress: 1 });
  });

  it('credits the first sale of a new day when the sale itself removes quest eligibility', () => {
    const boundary = 86_400_000;
    const ctx = makeCtx({ nowMs: boundary - 1 });
    Object.assign(ctx.config.modules, { shop: true, expeditions: false, hatchery: false });
    getOrCreateUser(ctx, 'p', 'P');
    const copies = ctx.db.insert(schema.dinos).values(Array.from({ length: 3 }, () => ({
      userId: 'p', speciesId: 'triceratops', hatchedAt: 0, lastFedAt: 0,
    }))).returning().all();
    const prepared = dailyRouterHooks.preDispatch!(ctx, 'p')!;
    ctx.setNow(boundary);
    sellDino(prepared, 'p', copies[0].id);
    const sale = questProgress(ctx, 'p').find(q => q.def.id === 'sell_2');
    expect(sale).toMatchObject({ row: { dayKey: dayKeyUTC(boundary), baseline: 0 }, progress: 1 });
    expect(ctx.db.select().from(schema.dinos).all()).toHaveLength(2);
  });

  it('dates the purchase and its progress to the same instant across season rollover', () => {
    const boundary = 30 * 86_400_000;
    const ctx = makeCtx({ nowMs: boundary - 1 });
    ctx.config.modules.daily = true;
    openParkFromHub(ctx, 'buyer', 'Buyer', ctx.now());
    const operation = dailyRouterHooks.preDispatch!(ctx, 'buyer')!;
    const apply = ctx.economy.apply.bind(ctx.economy);
    ctx.economy.apply = (...args) => { ctx.setNow(boundary); return apply(...args); };
    buyFood(operation, 'buyer', 'ferns', 2, newFoodOrder(operation));
    expect(seasonPoints({ ...ctx, now: () => boundary - 1 }, 'buyer')).toBe(1);
    expect(ctx.db.select().from(schema.seasonProgress).all().map(r => r.seasonIndex)).toEqual([0]);
  });

  it('protects the first order in a pre-existing park if its season write fails', async () => {
    const ctx = makeCtx();
    ctx.config.modules.daily = true;
    openParkFromHub(ctx, 'buyer', 'Buyer', ctx.now());
    const user = getOrCreateUser(ctx, 'buyer', 'Buyer');
    ctx.setNow(30 * 86_400_000); // The opened park has no baseline for this new season yet.
    const run = () => routeInteraction(ctx, testRegistry, fakeCommand({ name: 'shop', sub: 'food', user: 'buyer',
      options: { item: 'ferns', units: 2 } }).asInteraction(), dailyRouterHooks);
    ctx.db.$client.exec("CREATE TRIGGER fail_season BEFORE INSERT ON season_progress BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    const view = fakeCommand({ name: 'shop', sub: 'view', user: 'buyer' });
    await routeInteraction(ctx, testRegistry, view.asInteraction(), dailyRouterHooks);
    expect(JSON.stringify(view.replies[0])).toContain('Shop — today');
    await run();
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(user.cash);
    expect(ctx.db.select().from(schema.userStats).all()).toHaveLength(0);
    ctx.db.$client.exec('DROP TRIGGER fail_season');
    await run();
    expect(seasonPoints(ctx, 'buyer')).toBe(1);
  });

  it('rolls back a new park if its opening quest baseline cannot be recorded', async () => {
    const ctx = makeCtx();
    const run = () => routeInteraction(ctx, regWith([newUserCmd]),
      fakeCommand({ name: 'newuser', user: HATCH_SEED_USER }).asInteraction(), dailyRouterHooks);
    ctx.db.$client.exec("CREATE TRIGGER fail_board BEFORE INSERT ON daily_quests BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    await run();
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.foodInventory).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.userStats).all()).toHaveLength(0);
    ctx.db.$client.exec('DROP TRIGGER fail_board');
    await run();
    expect(questProgress(ctx, HATCH_SEED_USER).find(v => v.def.stat === 'eggs_hatched')?.progress).toBe(1);
  });

  it('a completed quest produces one ephemeral followUp naming /daily, and stamps the row; a repeat completion does not re-notify', async () => {
    const ctx = makeCtx();
    const uid = 'hint-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    const seeded = seedRow(ctx, uid, 0, 'hatch_1', 0, 1);
    const registry = regWith([playCmd]);

    const i1 = fakeCommand({ name: 'play', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, i1.asInteraction(), dailyRouterHooks);
    expect(i1.replies).toHaveLength(2);
    expect(replyText(i1.replies[1])).toContain('/daily');
    const row1 = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.id, seeded.id)).get()!;
    expect(row1.notifiedAt).toBe(ctx.now());

    const i2 = fakeCommand({ name: 'play', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, i2.asInteraction(), dailyRouterHooks);
    expect(i2.replies).toHaveLength(1); // no second followUp
  });

  it.each([false, true])('skips expired quest hints without consuming them (season ready: %s)', async season => {
    const ctx = makeCtx();
    const uid = 'slow-clock';
    getOrCreateUser(ctx, uid, uid);
    const seeded = seedRow(ctx, uid, 0, 'hatch_1', 0, 1);
    rollSeason(ctx, uid);
    if (season) track(ctx, uid, 'expeditions_claimed', 50);
    const i = fakeCommand({ name: 'play', user: uid, createdTimestamp: ctx.now() + 86_400_000 });
    await routeInteraction(ctx, regWith([playCmd]), i.asInteraction(), dailyRouterHooks);
    expect(i.replies).toHaveLength(season ? 2 : 1);
    if (season) expect(replyText(i.replies[1])).toContain('/season');
    expect(JSON.stringify(i.replies)).not.toContain('/daily');
    expect(ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.id, seeded.id)).get()!.notifiedAt).toBeNull();
  });

  it('keeps the replacement season hint available when a reset happens during followUp', async () => {
    const ctx = makeCtx();
    const uid = 'season-hint-reset';
    getOrCreateUser(ctx, uid, uid);
    rollSeason(ctx, uid);
    track(ctx, uid, 'expeditions_claimed', 50);
    const action = fakeCommand({ name: 'play', user: uid, createdTimestamp: ctx.now() });
    const deliver = action.asChatInput().followUp.bind(action.asChatInput());
    const follow = vi.spyOn(action.asChatInput(), 'followUp').mockImplementationOnce(async (payload) => {
      adminReset(ctx, uid);
      rollSeason(ctx, uid);
      return deliver(payload);
    });
    await routeInteraction(ctx, regWith([playCmd]), action.asInteraction(), dailyRouterHooks);
    expect(follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: expect.stringContaining('/season') }));
    expect(ctx.db.select().from(schema.seasonProgress).get()?.hintedRung).toBe(-1);
  });

  it('one action crossing two quests produces exactly one followUp and stamps both rows', async () => {
    const ctx = makeCtx();
    const uid = 'cross-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    seedRow(ctx, uid, 0, 'fight_5', 0, 1);
    seedRow(ctx, uid, 1, 'win_3', 0, 1);
    const registry = regWith([playBothCmd]);

    const i = fakeCommand({ name: 'playboth', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, i.asInteraction(), dailyRouterHooks);
    expect(i.replies).toHaveLength(2); // own reply + exactly one combined followUp
    expect(replyText(i.replies[1])).toContain('/daily');

    const rows = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, uid)).all();
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.notifiedAt).toBe(ctx.now());
  });

  it('a command named daily never triggers the hint, even completing a quest', async () => {
    const ctx = makeCtx();
    const uid = 'daily-cmd-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    seedRow(ctx, uid, 0, 'hatch_1', 0, 1);
    const registry = regWith([dailySyntheticCmd]);

    const i = fakeCommand({ name: 'daily', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, i.asInteraction(), dailyRouterHooks);
    expect(i.replies).toHaveLength(1);
    const view = questProgress(ctx, uid).find((v) => v.def.stat === 'eggs_hatched')!;
    expect(view.complete).toBe(true);
    expect(view.row.notifiedAt).toBeNull();
  });

  it('a command named achievements never triggers the hint, even completing a quest', async () => {
    const ctx = makeCtx();
    const uid = 'achievements-cmd-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    seedRow(ctx, uid, 0, 'hatch_1', 0, 1);
    const achievementsSyntheticCmd: CommandDef = {
      data: sc('achievements'),
      async execute(ctx2, i) { track(ctx2, i.user.id, 'eggs_hatched', 1); await i.reply('ok'); },
    };
    const registry = regWith([achievementsSyntheticCmd]);

    const i = fakeCommand({ name: 'achievements', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, i.asInteraction(), dailyRouterHooks);
    expect(i.replies).toHaveLength(1);
  });

  it('a command named hub never triggers the hint, even completing a quest, and leaves notifiedAt null', async () => {
    const ctx = makeCtx();
    const uid = 'hub-cmd-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    seedRow(ctx, uid, 0, 'hatch_1', 0, 1);
    const registry = regWith([hubSyntheticCmd]);

    const i = fakeCommand({ name: 'hub', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, i.asInteraction(), dailyRouterHooks);
    expect(i.replies).toHaveLength(1);
    const view = questProgress(ctx, uid).find((v) => v.def.stat === 'eggs_hatched')!;
    expect(view.complete).toBe(true);
    expect(view.row.notifiedAt).toBeNull();
  });

  // The control: same completed-quest state as the two hub cases above/below, but a
  // non-exempt command name. If this stopped hinting too, the hint mechanism itself would
  // be broken and the hub cases would be vacuous — this proves the hint still fires when
  // nothing exempts it, so the hub cases are proof of suppression, not proof of breakage.
  it('a non-exempt command with the same completed-quest state still hints (control)', async () => {
    const ctx = makeCtx();
    const uid = 'hub-control-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    const seeded = seedRow(ctx, uid, 0, 'hatch_1', 0, 1);
    const registry = regWith([playCmd]);

    const i = fakeCommand({ name: 'play', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, i.asInteraction(), dailyRouterHooks);
    expect(i.replies).toHaveLength(2);
    expect(replyText(i.replies[1])).toContain('/daily');
    const row = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.id, seeded.id)).get()!;
    expect(row.notifiedAt).toBe(ctx.now());
  });

  it('a button under the ach prefix never triggers the hint', async () => {
    const ctx = makeCtx();
    const uid = 'u1';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    seedRow(ctx, uid, 0, 'hatch_1', 0, 1);
    const achComponent: ComponentDef = {
      prefix: 'ach',
      async execute(ctx2, i) { track(ctx2, i.user.id, 'eggs_hatched', 1); await i.update({ content: 'x' }); },
    };
    const registry = regWith([], [achComponent]);

    const b = fakeButton({ customId: 'ach:page:u1:2', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, b.asInteraction(), dailyRouterHooks);
    expect(b.replies).toHaveLength(1);
  });

  it('a button under the daily prefix never triggers the hint', async () => {
    const ctx = makeCtx();
    const uid = 'u2';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    seedRow(ctx, uid, 0, 'hatch_1', 0, 1);
    const dailyComponent: ComponentDef = {
      prefix: 'daily',
      async execute(ctx2, i) { track(ctx2, i.user.id, 'eggs_hatched', 1); await i.update({ content: 'x' }); },
    };
    const registry = regWith([], [dailyComponent]);

    const b = fakeButton({ customId: 'daily:claim:u2', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, b.asInteraction(), dailyRouterHooks);
    expect(b.replies).toHaveLength(1);
  });

  it('a button under the hub prefix never triggers the hint', async () => {
    const ctx = makeCtx();
    const uid = 'u-hub';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    const seeded = seedRow(ctx, uid, 0, 'hatch_1', 0, 1);
    const hubComponent: ComponentDef = {
      prefix: 'hub',
      async execute(ctx2, i, prepareAction) {
        ctx2.db.transaction(() => track(prepareAction!(), i.user.id, 'eggs_hatched', 1), { behavior: 'immediate' });
        await i.update({ content: 'x' });
      },
    };
    const registry = regWith([], [hubComponent]);

    const b = fakeButton({ customId: `hub:refresh:${uid}:fixture`, user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, b.asInteraction(), dailyRouterHooks);
    expect(b.replies).toHaveLength(1);
    const row = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.id, seeded.id)).get()!;
    expect(row.notifiedAt).toBeNull();
  });

  it('a command that completes a quest without replying leaves the hint owed for the next command', async () => {
    const ctx = makeCtx();
    const uid = 'noreply-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    const seeded = seedRow(ctx, uid, 0, 'hatch_1', 0, 1);
    const registry = regWith([noreplyCmd, playCmd]);

    const i1 = fakeCommand({ name: 'noreply', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, i1.asInteraction(), dailyRouterHooks);
    expect(i1.replies).toHaveLength(0);
    let row = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.id, seeded.id)).get()!;
    expect(row.notifiedAt).toBeNull();

    const i2 = fakeCommand({ name: 'play', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, i2.asInteraction(), dailyRouterHooks);
    expect(i2.replies).toHaveLength(2);
    expect(replyText(i2.replies[1])).toContain('/daily');
    row = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.id, seeded.id)).get()!;
    expect(row.notifiedAt).toBe(ctx.now());
  });

  it('does not stamp notifiedAt if the followUp send itself fails, leaving the hint owed', async () => {
    const ctx = makeCtx();
    const uid = 'follow-fail-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    const seeded = seedRow(ctx, uid, 0, 'hatch_1', 0, 1);
    const registry = regWith([playCmd]);

    const fi = fakeCommand({ name: 'play', user: uid, createdTimestamp: ctx.now() });
    const interaction = fi.asInteraction() as unknown as { followUp(payload: unknown): Promise<void> };
    interaction.followUp = async () => { throw new Error('discord unavailable'); };
    await expect(routeInteraction(ctx, registry, fi.asInteraction(), dailyRouterHooks)).resolves.toBeUndefined();

    expect(fi.replies).toHaveLength(1); // only the command's own reply; the failed followUp never landed
    const row = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.id, seeded.id)).get()!;
    expect(row.notifiedAt).toBeNull();
  });

  it('autocomplete interactions never roll or hint', async () => {
    const ctx = makeCtx();
    const registry = regWith([{
      data: sc('ac2'),
      async execute() { /* unused */ },
      async autocomplete(_ctx, i) { await i.respond([]); },
    }]);
    const i = fakeAutocomplete({ name: 'ac2', user: 'autouser', focused: { name: 'q', value: '' } });
    await routeInteraction(ctx, registry, i.asInteraction(), dailyRouterHooks);
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  });

  it('a claimed quest never re-triggers the hint even if it still reads as complete', async () => {
    const ctx = makeCtx();
    const uid = 'claimed-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    ctx.db.insert(schema.dailyQuests).values({
      userId: uid, dayKey: dayKeyUTC(ctx.now()), slot: 0, questId: 'hatch_1', issuedDefinition: QUESTS.find(q => q.id === 'hatch_1')!,
      baseline: 0, target: 1, claimedAt: ctx.now(),
    }).run();
    const registry = regWith([playCmd]);

    const i = fakeCommand({ name: 'play', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, i.asInteraction(), dailyRouterHooks);
    expect(i.replies).toHaveLength(1);
  });

  // Distinguishes the badge stamp's placement from the daily-quest hint's exemptions,
  // which govern completely different concerns: EXEMPT_COMMANDS/EXEMPT_PREFIXES silence a
  // hint about a screen the player is already on, and have nothing to do with the season
  // track. A command named 'daily' is exempt from the hint but must still cross the
  // capstone and stamp the badge in the very same dispatch.
  it('a command named daily still stamps the season badge on crossing, even though it is hint-exempt', async () => {
    const ctx = makeCtx();
    const uid = 'season-badge-daily-cmd-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    const dailyCapstoneCmd: CommandDef = {
      data: sc('daily'),
      async execute(ctx2, i) {
        track(ctx2, i.user.id, 'expeditions_claimed', 50);   // 250
        track(ctx2, i.user.id, 'battles_fought', 1000);      // +250 = 500
        track(ctx2, i.user.id, 'eggs_hatched', 75);           // +225 = 725
        track(ctx2, i.user.id, 'dinos_fed', 360);             // +120 = 845 >= 800
        await i.reply('ok');
      },
    };
    const registry = regWith([dailyCapstoneCmd]);

    await routeInteraction(ctx, registry, fakeCommand({ name: 'daily', user: uid }).asInteraction(), dailyRouterHooks);

    expect(seasonBadges(ctx, uid).count).toBe(1);
  });

  // Same distinction as the daily-cmd season-badge case above, for /hub: EXEMPT_COMMANDS
  // silences the quest hint TEXT only and has nothing to do with the season track, so a
  // command named 'hub' must still cross the capstone and stamp the badge in the same
  // dispatch that its hint is suppressed in.
  it('a command named hub still stamps the season badge on crossing, even though it is hint-exempt', async () => {
    const ctx = makeCtx();
    const uid = 'season-badge-hub-cmd-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    const hubCapstoneCmd: CommandDef = {
      data: sc('hub'),
      async execute(ctx2, i, prepareAction) {
        // Like a real accepted visit, bind progress before advancing counters.
        ctx2.db.transaction(() => {
          const accepted = prepareAction!();
          track(accepted, i.user.id, 'expeditions_claimed', 50);   // 250
          track(accepted, i.user.id, 'battles_fought', 1000);      // +250 = 500
          track(accepted, i.user.id, 'eggs_hatched', 75);           // +225 = 725
          track(accepted, i.user.id, 'dinos_fed', 360);             // +120 = 845 >= 800
        }, { behavior: 'immediate' });
        await i.reply('ok');
      },
    };
    const registry = regWith([hubCapstoneCmd]);

    await routeInteraction(ctx, registry, fakeCommand({ name: 'hub', user: uid }).asInteraction(), dailyRouterHooks);

    expect(seasonBadges(ctx, uid).count).toBe(1);
  });

  it('routeInteraction with no hooks argument still works and neither rolls nor hints (back-compat)', async () => {
    const ctx = makeCtx();
    const uid = 'no-hooks-user';
    ctx.db.insert(schema.users).values({ discordId: uid, lastCollectAt: 0, createdAt: 0 }).run();
    const registry = regWith([playCmd]);

    const i = fakeCommand({ name: 'play', user: uid, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, registry, i.asInteraction());
    expect(i.replies).toHaveLength(1);
    expect(ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, uid)).all()).toHaveLength(0);
  });
});
