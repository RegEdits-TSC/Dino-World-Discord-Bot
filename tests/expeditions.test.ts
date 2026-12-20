import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import { makeCtx, fakeCommand, replyText } from './harness.js';
import { getOrCreateUser, openParkFromHub, verifyHubOpening } from '../src/modules/park/service.js';
import { startExpedition, activeExpedition, claimExpedition, listSites, ExpeditionError } from '../src/modules/expeditions/service.js';
import { createDb, migrateDb, schema } from '../src/core/db/index.js';
import { EconomyService } from '../src/core/economy.js';
import { Scheduler } from '../src/core/scheduler.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STARTER_FOOD } from '../src/data/foods.js';
import { eq } from 'drizzle-orm';
import { assetImage } from '../src/core/images.js';

// assetImage is a pass-through spy by default (calls the real implementation),
// so every test in this file except the two degrade-path tests below is
// unaffected. Those two override exactly one queued call via
// mockImplementationOnce to force a miss without touching real asset files.
vi.mock('../src/core/images.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/images.js')>();
  return { ...actual, assetImage: vi.fn(actual.assetImage) };
});

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx(); getOrCreateUser(ctx, 'u1', 'Reg'); ctx.economy.apply('u1', { cash: 50_000 }, 'seed', 0); });

describe('expeditions', () => {
  it('lists only unlocked sites by high-water', () => {
    expect(listSites(0).map((s) => s.id)).toEqual(['coastal_dig']);
    expect(listSites(950).length).toBe(6);
    expect(listSites(1000).map((s) => s.id)).toContain('founders_park');
  });
  it('starts an expedition, charges cost, enqueues a return timer, blocks a second start', () => {
    const exp = startExpedition(ctx, 'u1', 'coastal_dig', 'g1');
    expect(exp.returnsAt).toBe(ctx.now() + 15 * 60_000);
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!.cash).toBe(500 + 50_000 - 200); // 500 starting + 50,000 seed - 200 cost
    expect(ctx.db.select().from(schema.timers).all()).toHaveLength(1);
    expect(() => startExpedition(ctx, 'u1', 'coastal_dig', 'g1')).toThrow(ExpeditionError);
  });
  it('prevents another writer from replacing the Hub opening while sampling its verification time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dino-hub-proof-'));
    const path = join(dir, 'fixture.db');
    const first = createDb(path);
    const second = createDb(path);
    try {
      migrateDb(first);
      second.$client.pragma('busy_timeout = 0');
      const opening = { ...ctx, db: first };
      first.$client.exec('UPDATE food_order_clock SET last_lifecycle_at_ms = 1');
      expect(first.transaction(() => openParkFromHub(opening, 'p', 'Player', 10))).toBe(true);
      const replace = () => second.$client.exec('UPDATE users SET hub_opened_at_ms = NULL');
      const now = vi.fn(() => {
        expect(replace).toThrow(/database is locked/i);
        return 13;
      });
      verifyHubOpening({ ...opening, now }, 'p');
      expect(now).toHaveBeenCalledOnce();
      expect(first.select().from(schema.users).get()?.hubVerifiedAt).toBe(13);
      expect(replace).not.toThrow();
    } finally {
      second.$client.close();
      first.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('reserves the active slot before a second connection can pay for a dig', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dino-expedition-'));
    const path = join(dir, 'fixture.db');
    const first = createDb(path);
    const second = createDb(path);
    try {
      migrateDb(first);
      second.$client.pragma('busy_timeout = 0');
      const player = 'fixture-player';
      const contender = { ...ctx, db: second, economy: new EconomyService(second), scheduler: new Scheduler(second) };
      const initiating = { ...ctx, db: first, economy: new EconomyService(first), scheduler: new Scheduler(first) };
      getOrCreateUser(initiating, player, 'Fixture');
      const startAgain = () => startExpedition(contender, player, 'coastal_dig', null);
      // Interleave a second connection after the first checks the active slot.
      const now = vi.fn(() => {
        expect(startAgain).toThrow(/database is locked/i);
        return 0;
      });
      startExpedition({ ...initiating, now }, player, 'coastal_dig', null);
      expect(now).toHaveBeenCalledOnce();
      expect(startAgain).toThrow('already have an expedition');
      expect(first.select().from(schema.expeditions).all()).toHaveLength(1);
      expect(first.select().from(schema.timers).all()).toHaveLength(1);
      expect(first.select().from(schema.users).get()!.cash).toBe(300);
    } finally {
      second.$client.close();
      first.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('rejects a locked site', () => {
    expect(() => startExpedition(ctx, 'u1', 'volcano_core', 'g1')).toThrow(ExpeditionError);
  });
  it('an anchored claim selects its own ready row if older data has two active digs', () => {
    const first = startExpedition(ctx, 'u1', 'coastal_dig', 'g1');
    const second = ctx.db.insert(schema.expeditions).values({
      userId: 'u1', siteId: 'coastal_dig', departedAt: ctx.now(), returnsAt: first.returnsAt,
    }).returning().get();
    ctx.setNow(second.returnsAt);
    claimExpedition(ctx, 'u1', second.id);
    expect(activeExpedition(ctx, 'u1')?.id).toBe(first.id);
    expect(() => claimExpedition(ctx, 'u1', second.id)).toThrow('out of date');
    expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(1);
  });

  it('the slash command collects a ready legacy dig even if an older row is still in flight', async () => {
    const flying = startExpedition(ctx, 'u1', 'coastal_dig', 'g1');
    const ready = ctx.db.insert(schema.expeditions).values({
      userId: 'u1', siteId: 'coastal_dig', departedAt: 0, returnsAt: 1,
    }).returning().get();
    ctx.setNow(1);
    expect(activeExpedition(ctx, 'u1')?.id).toBe(ready.id);
    for (let attempt = 0; attempt < 2; attempt++) {
      const cmd = fakeCommand({ name: 'expedition', sub: 'claim', user: 'u1', guild: 'g1' });
      await expeditionsModule.commands[0].execute(ctx, cmd.asChatInput());
      if (attempt === 1) expect(replyText(cmd.replies[0])).toContain('not returned yet');
    }
    expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(1);
    expect(activeExpedition(ctx, 'u1')).toEqual(flying);
  });

  it('rolls back the claim and all its rewards when the final stat write fails', () => {
    const dig = startExpedition(ctx, 'u1', 'coastal_dig', 'g1');
    ctx.setNow(dig.returnsAt);
    const snapshot = () => ({
      users: ctx.db.select().from(schema.users).all(), food: ctx.db.select().from(schema.foodInventory).all(),
      eggs: ctx.db.select().from(schema.eggs).all(), ledger: ctx.db.select().from(schema.txLog).all(),
      expedition: activeExpedition(ctx, 'u1'), stats: ctx.db.select().from(schema.userStats).all(),
    });
    const before = snapshot();
    ctx.db.$client.exec("CREATE TRIGGER fail_claim BEFORE INSERT ON user_stats BEGIN SELECT RAISE(ABORT,'stat unavailable'); END");
    expect(() => claimExpedition(ctx, 'u1', dig.id)).toThrow('stat unavailable');
    expect(snapshot()).toEqual(before);
    ctx.db.$client.exec('DROP TRIGGER fail_claim');
    claimExpedition(ctx, 'u1', dig.id);
    expect(snapshot().eggs).toHaveLength(1);
  });

  it('claim before return fails; claim after return yields an egg + bonuses and unblocks the next start', () => {
    startExpedition(ctx, 'u1', 'coastal_dig', 'g1');
    expect(() => claimExpedition(ctx, 'u1')).toThrow(ExpeditionError);
    ctx.setNow(ctx.now() + 15 * 60_000);
    const { loot } = claimExpedition(ctx, 'u1');
    expect(['common', 'uncommon']).toContain(loot.eggRarity);
    expect(ctx.db.select().from(schema.eggs).where(eq(schema.eggs.userId, 'u1')).all()).toHaveLength(1);
    expect(loot.food.qty).toBeGreaterThanOrEqual(2);
    expect(['ferns', 'fish']).toContain(loot.food.foodId);
    expect(ctx.economy.getFoodInventory('u1')[loot.food.foodId]).toBe((STARTER_FOOD[loot.food.foodId] ?? 0) + loot.food.qty);
    expect(activeExpedition(ctx, 'u1')).toBeUndefined();
    startExpedition(ctx, 'u1', 'coastal_dig', 'g1');
  });
});

import { expeditionsModule } from '../src/modules/expeditions/index.js';

describe('expeditions module', () => {
  it('/expedition start dispatches and enqueues a return timer', async () => {
    openParkFromHub(ctx, 'u1', 'Reg', ctx.now());
    const i = fakeCommand({ name: 'expedition', sub: 'start', user: 'u1', guild: 'g1', options: { site: 'coastal_dig' } });
    await expeditionsModule.commands[0].execute(ctx, i.asChatInput());
    expect(i.replies).toHaveLength(1);
    expect(ctx.db.select().from(schema.timers).all()).toHaveLength(1);
  });
  it('/expedition claim on nothing gives an ephemeral error', async () => {
    const i = fakeCommand({ name: 'expedition', sub: 'claim', user: 'u1', guild: 'g1' });
    await expeditionsModule.commands[0].execute(ctx, i.asChatInput());
    expect((i.replies[0] as { flags?: unknown }).flags).toBeDefined();   // ephemeral
  });
});

describe('expedition visuals', () => {
  it('/expedition start replies with a site embed', async () => {
    openParkFromHub(ctx, 'u1', 'Reg', ctx.now());
    ctx.economy.apply('u1', { cash: 1_000 }, 'seed', 0);
    const i = fakeCommand({ name: 'expedition', sub: 'start', user: 'u1', guild: 'g1', options: { site: 'coastal_dig' } });
    await expeditionsModule.commands[0].execute(ctx, i.asChatInput());
    const payload = i.replies[0] as { embeds: Array<{ toJSON(): { title?: string } }> };
    expect(payload.embeds[0].toJSON().title).toBe('🧭 🐚 Coastal Dig');
  });
  it('/expedition claim ships the site banner AND thumb together', async () => {
    // Two assets in one payload: the second assetImage must APPEND. A plain
    // `payload.files = [thumb.file]` drops the banner and leaves the embed's
    // image pointing at an attachment:// URL that was never uploaded.
    ctx.economy.apply('u1', { cash: 1_000 }, 'seed', 0);
    startExpedition(ctx, 'u1', 'coastal_dig', 'g1');
    ctx.setNow(ctx.now() + 16 * 60_000);
    const i = fakeCommand({ name: 'expedition', sub: 'claim', user: 'u1', guild: 'g1' });
    await expeditionsModule.commands[0].execute(ctx, i.asChatInput());
    const payload = i.replies[0] as {
      embeds: Array<{ toJSON(): { title?: string; image?: { url: string }; thumbnail?: { url: string } } }>;
      files?: Array<{ name?: string | null }>;
    };
    const embed = payload.embeds[0].toJSON();
    expect(embed.title).toBe('🧭 🐚 Coastal Dig — returned!');
    // The banner is now seeded on i.user.id ('u1' here), but coastal_dig-banner hashes
    // to index 0 for 'u1' and index 0 IS the base file, so this literal is unchanged —
    // see the 'u2' pin below for an assertion that actually moves with the seed.
    expect(embed.image?.url).toBe('attachment://coastal_dig-banner.webp');
    expect(embed.thumbnail?.url).toBe('attachment://coastal_dig-thumb.webp');
    const names = payload.files!.map((f) => f.name);
    expect(names).toContain('coastal_dig-banner.webp');
    expect(names).toContain('coastal_dig-thumb.webp');
  });
  it('/expedition claim seeds the banner on the viewer, not fixed to the base face', async () => {
    const u2ctx = makeCtx();
    getOrCreateUser(u2ctx, 'u2', 'Reg2');
    u2ctx.economy.apply('u2', { cash: 1_000 }, 'seed', 0);
    startExpedition(u2ctx, 'u2', 'coastal_dig', 'g1');
    u2ctx.setNow(u2ctx.now() + 16 * 60_000);
    const i = fakeCommand({ name: 'expedition', sub: 'claim', user: 'u2', guild: 'g1' });
    await expeditionsModule.commands[0].execute(u2ctx, i.asChatInput());
    const payload = i.replies[0] as {
      embeds: Array<{ toJSON(): { image?: { url: string } } }>;
      files?: Array<{ name?: string | null }>;
    };
    // 'u2' hashes coastal_dig-banner to -v2, unlike 'u1' above — this is the pin that
    // actually goes red if the seed argument at the call site is removed.
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://coastal_dig-banner-v2.webp');
    expect(payload.files!.map((f) => f.name)).toContain('coastal_dig-banner-v2.webp');
  });
  it('/expedition claim still attaches the thumb when the banner is missing', async () => {
    // Degrade path 1/2: the two assetImage lookups are independent `if`
    // blocks — a miss on the banner call must not suppress the thumb.
    vi.mocked(assetImage).mockImplementationOnce(() => null);   // banner call (1st) -> missing
    ctx.economy.apply('u1', { cash: 1_000 }, 'seed', 0);
    startExpedition(ctx, 'u1', 'coastal_dig', 'g1');
    ctx.setNow(ctx.now() + 16 * 60_000);
    const i = fakeCommand({ name: 'expedition', sub: 'claim', user: 'u1', guild: 'g1' });
    await expeditionsModule.commands[0].execute(ctx, i.asChatInput());
    expect(i.replies).toHaveLength(1);   // embed still sends
    const payload = i.replies[0] as {
      embeds: Array<{ toJSON(): { title?: string; image?: { url: string }; thumbnail?: { url: string } } }>;
      files?: Array<{ name?: string | null }>;
    };
    const embed = payload.embeds[0].toJSON();
    expect(embed.title).toBe('🧭 🐚 Coastal Dig — returned!');
    expect(embed.image).toBeUndefined();
    expect(embed.thumbnail?.url).toBe('attachment://coastal_dig-thumb.webp');
    expect(payload.files!.map((f) => f.name)).toEqual(['coastal_dig-thumb.webp']);
  });
  it('/expedition claim still attaches the banner when the thumb is missing', async () => {
    // Degrade path 2/2: the mirror case — a miss on the thumb call must not
    // suppress the banner that was already appended to payload.files.
    const { assetImage: realAssetImage } = await vi.importActual<typeof import('../src/core/images.js')>('../src/core/images.js');
    vi.mocked(assetImage)
      .mockImplementationOnce((...args) => realAssetImage(...args))   // banner call (1st) -> real, seed forwarded
      .mockImplementationOnce(() => null);                                 // thumb call (2nd) -> missing
    ctx.economy.apply('u1', { cash: 1_000 }, 'seed', 0);
    startExpedition(ctx, 'u1', 'coastal_dig', 'g1');
    ctx.setNow(ctx.now() + 16 * 60_000);
    const i = fakeCommand({ name: 'expedition', sub: 'claim', user: 'u1', guild: 'g1' });
    await expeditionsModule.commands[0].execute(ctx, i.asChatInput());
    expect(i.replies).toHaveLength(1);   // embed still sends
    const payload = i.replies[0] as {
      embeds: Array<{ toJSON(): { title?: string; image?: { url: string }; thumbnail?: { url: string } } }>;
      files?: Array<{ name?: string | null }>;
    };
    const embed = payload.embeds[0].toJSON();
    expect(embed.title).toBe('🧭 🐚 Coastal Dig — returned!');
    expect(embed.image?.url).toBe('attachment://coastal_dig-banner.webp');
    expect(embed.thumbnail).toBeUndefined();
    expect(payload.files!.map((f) => f.name)).toEqual(['coastal_dig-banner.webp']);
  });
  it('/expedition status with none active is an ephemeral hint', async () => {
    const ctx = makeCtx(); getOrCreateUser(ctx, 'u1', 'u1');
    const cmd = expeditionsModule.commands.find((c) => c.data.name === 'expedition')!;
    const i = fakeCommand({ name: 'expedition', sub: 'status', user: 'u1' });
    await cmd.execute(ctx, i.asChatInput());
    expect(replyText(i.replies[0])).toContain('No active expedition');
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });
  it('/expedition status while digging shows the countdown embed', async () => {
    const ctx = makeCtx(); getOrCreateUser(ctx, 'u1', 'u1');
    startExpedition(ctx, 'u1', 'coastal_dig', null);
    const cmd = expeditionsModule.commands.find((c) => c.data.name === 'expedition')!;
    const i = fakeCommand({ name: 'expedition', sub: 'status', user: 'u1' });
    await cmd.execute(ctx, i.asChatInput());
    const embeds = (i.replies[0] as { embeds?: Array<{ toJSON?: () => unknown }> }).embeds ?? [];
    expect(embeds.length).toBe(1);
    expect(JSON.stringify(embeds.map((e) => (e.toJSON ? e.toJSON() : e)))).toContain('Digging');
  });
});

describe('/expedition start insufficiency', () => {
  it('names the site and quotes the shortfall', async () => {
    openParkFromHub(ctx, 'u1', 'Reg', ctx.now());
    ctx.db.update(schema.users).set({ cash: 45 }).where(eq(schema.users.discordId, 'u1')).run();
    const cmd = expeditionsModule.commands[0];
    const i = fakeCommand({ name: 'expedition', sub: 'start', user: 'u1', options: { site: 'coastal_dig' } });
    await cmd.execute(ctx, i.asChatInput());
    // Class 2: ONE multiplier. Coastal Dig unlocks at rating 0, its cost is the frozen literal
    // 200 in src/data/sites.ts, and eventMods(0).expeditionFee is 1 on clear_skies — no daily
    // deal exists on this path — so the literal is safe. The probe prints both halves.
    // An expedition site is a proper place name, so no article: 'Coastal Dig costs 200'.
    expect(replyText(i.replies[0]))
      .toBe('Not enough cash — Coastal Dig costs 200, you have 45 (155 short).');
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });
});
