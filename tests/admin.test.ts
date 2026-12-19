import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import { eq, and } from 'drizzle-orm';
import { makeCtx, fakeCommand, fakeButton, replyText, testRegistry } from './harness.js';
import { logger } from '../src/core/logger.js';
import { routeInteraction } from '../src/core/router.js';
import { schema } from '../src/core/db/index.js';
import { getOrCreateUser, pendingIncome, collectIncome, buildLot } from '../src/modules/park/service.js';
import { settleEscapes } from '../src/modules/park/escapes.js';
import { startBreeding, claimBreeding } from '../src/modules/genelab/service.js';
import { BREED_MS } from '../src/data/breeding.js';
import { requireOwner } from '../src/modules/admin/guard.js';
import { FEED_BATCH_REASON, FEED_REFUND_REASON } from '../src/core/economy.js';
import { adminGive, adminReset, adminFastForward, adminReverse, AdminError, movedNothing, quoteReversal } from '../src/modules/admin/service.js';
import { setMotto, setFeaturedDino } from '../src/modules/park/showcase.js';
import { adminModule } from '../src/modules/admin/index.js';
import { ledgerPayload } from '../src/modules/admin/ledger.js';
import { PAGE_SIZE } from '../src/core/paginate.js';
import { replacementQuote } from '../src/modules/park/replacement.js';
import { hatchEgg, incubateEgg } from '../src/modules/hatchery/service.js';
import { buyEgg } from '../src/modules/shop/service.js';
import { createTrade } from '../src/modules/trading/service.js';
import { locksFor } from '../src/core/locks.js';
import { TRADE_MIN_RATING, TRADE_EXPIRY_MS } from '../src/data/trade.js';
import { ENERGY_CAP, DUEL_START_RATING, DUEL_PAIR_COOLDOWN_MS } from '../src/data/battle/constants.js';
import { settleEnergy } from '../src/data/battle/energy.js';
import { track } from '../src/core/stats.js';
import { dayKeyUTC, DAY_MS } from '../src/core/clock.js';
import { QUESTS } from '../src/data/quests.js';
import { rollDailyQuests, claimQuests } from '../src/modules/daily/service.js';
import { recordSpeciesSeen, seenSpecies, firstSeenAt } from '../src/core/species-seen.js';
import { cooldownUntil } from '../src/modules/duels/service.js';
import { rollSeason } from '../src/modules/daily/season.js';

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx(); });   // config.ownerId === 'owner'

describe('requireOwner', () => {
  it('lets the owner through with no reply', async () => {
    const cmd = fakeCommand({ name: 'admin', sub: 'give', user: 'owner' });
    expect(await requireOwner(ctx, cmd.asChatInput())).toBe(true);
    expect(cmd.replies).toHaveLength(0);
  });
  it('rejects a non-owner ephemerally', async () => {
    const cmd = fakeCommand({ name: 'admin', sub: 'give', user: 'mallory' });
    expect(await requireOwner(ctx, cmd.asChatInput())).toBe(false);
    expect((cmd.replies[0] as { content: string }).content).toContain('Owner only');
  });
});

describe('adminGive', () => {
  it('grants cash + a dino atomically and recomputes rating', () => {
    getOrCreateUser(ctx, 'p', 'P');   // starts with 500 cash
    adminGive(ctx, 'p', { cash: 1000, dinoSpecies: 'triceratops' });
    const u = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'p')).get()!;
    expect(u.cash).toBe(1500);
    const dinos = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, 'p')).all();
    expect(dinos).toHaveLength(1);
    expect(dinos[0].speciesId).toBe('triceratops');
    expect(u.parkRating).toBeGreaterThan(0);   // recomputed with the new dino
  });
  it('grants an egg with the admin source and null species', () => {
    getOrCreateUser(ctx, 'p', 'P');
    adminGive(ctx, 'p', { eggRarity: 'legendary' });
    const egg = ctx.db.select().from(schema.eggs).where(eq(schema.eggs.userId, 'p')).get()!;
    expect(egg.rarity).toBe('legendary');
    expect(egg.source).toBe('admin');
    expect(egg.speciesId).toBeNull();
  });
  it('rejects an empty give and an unknown species', () => {
    expect(() => adminGive(ctx, 'p', {})).toThrow(AdminError);
    expect(() => adminGive(ctx, 'p', { dinoSpecies: 'godzilla' })).toThrow(AdminError);
  });
  it('grants a typed food stack', () => {
    getOrCreateUser(ctx, 'p', 'P');
    adminGive(ctx, 'p', { food: { foodId: 'goat', qty: 5 } });
    expect(ctx.economy.getFoodInventory('p').goat).toBe(5);
  });
});

describe('adminReset', () => {
  it('wipes a player’s stuff and restores new-player defaults', () => {
    getOrCreateUser(ctx, 'p', 'P');
    adminGive(ctx, 'p', { cash: 9000, shards: 50, dinoSpecies: 'triceratops', eggRarity: 'rare' });
    ctx.db.insert(schema.lots).values({ userId: 'p', type: 'paddock', kind: 'carnivore_paddock', name: 'Pen' }).run();
    adminReset(ctx, 'p');
    const u = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'p')).get()!;
    expect(u.cash).toBe(500);
    expect(ctx.economy.getFoodInventory('p')).toEqual({ ferns: 10, fish: 10 });
    expect(u.shards).toBe(0);
    expect(u.parkRating).toBe(0);
    expect(u.ratingHighWater).toBe(0);
    expect(u.legacyRankBest).toBe(0);
    expect(u.parkName).toBe('New Park');
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, 'p')).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.eggs).where(eq(schema.eggs.userId, 'p')).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.lots).where(eq(schema.lots.userId, 'p')).all()).toHaveLength(0);
    expect(u.displayName).toBe('P');   // user row kept
  });
  it('reset clears the landmark tier', () => {
    getOrCreateUser(ctx, 'u1', 'U1');
    ctx.db.update(schema.users).set({ landmarkTier: 4 }).where(eq(schema.users.discordId, 'u1')).run();
    adminReset(ctx, 'u1');
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!.landmarkTier).toBe(0);
  });
  it('reset clears the legacy rank high-water, the one path that makes legacyPoints drop', () => {
    // legacyRank resolves against max(stored, computed) so an earned rank is never lost
    // (src/modules/park/ranks.ts) — but adminReset deletes species_seen, achievement_claims
    // and battle_progress, so it's the one path in the codebase that makes the COMPUTED
    // total drop. Without this, a wiped account would keep showing its pre-reset rank on
    // /park view and /dex list forever.
    getOrCreateUser(ctx, 'u1', 'U1');
    ctx.db.update(schema.users).set({ legacyRankBest: 50 }).where(eq(schema.users.discordId, 'u1')).run();
    adminReset(ctx, 'u1');
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!.legacyRankBest).toBe(0);
  });
  it('reset clears the park showcase', () => {
    getOrCreateUser(ctx, 'u1', 'Reg');
    const d = ctx.db.insert(schema.dinos)
      .values({ userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 })
      .returning().get();
    setMotto(ctx, 'u1', 'Where the big ones live');
    setFeaturedDino(ctx, 'u1', d.id);
    adminReset(ctx, 'u1');
    const row = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!;
    expect(row.motto).toBe('');
    // featuredFor would already resolve a stale id to null, but SQLite reuses ids after a
    // delete (the table has no AUTOINCREMENT keyword), so a reset account's next hatch can
    // land on the very id left behind and silently re-feature a dino nobody chose.
    expect(row.featuredDinoId).toBeNull();
  });
});

describe('adminReset + trades', () => {
  it('unlocks a counterparty’s escrowed items when the reset target is the recipient', () => {
    getOrCreateUser(ctx, 'o', 'O');
    getOrCreateUser(ctx, 't', 'T');
    ctx.db.update(schema.users).set({ parkRating: TRADE_MIN_RATING }).run();   // both 4★ so createTrade passes
    const dino = ctx.db.insert(schema.dinos).values({ userId: 'o', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 }).returning().get();
    createTrade(ctx, 'o', 't', { dinoIds: [dino.id], eggIds: [], cash: 0, foods: {} }, { dinoIds: [], eggIds: [], cash: 0, foods: {} });
    // dino now escrowed, owned by o, in a pending o->t trade
    expect(locksFor(ctx, 'o').dinos.has(dino.id)).toBe(true);
    adminReset(ctx, 't');   // t is the RECIPIENT
    const d = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, dino.id)).get()!;
    expect(d.userId).toBe('o');                             // still o's
    expect(locksFor(ctx, 'o').dinos.has(dino.id)).toBe(false);   // freed, not stranded
  });
});

describe('adminReset + breedings', () => {
  it('clears pending breedings so no lock outlives the dinos it named', () => {
    getOrCreateUser(ctx, 'p', 'P');
    ctx.economy.apply('p', { cash: 500_000 }, 'test', 0);
    buildLot(ctx, 'p', 'gene_lab');
    const pen = buildLot(ctx, 'p', 'herbivore_paddock');
    const mk = (speciesId: string) => ctx.db.insert(schema.dinos).values({
      userId: 'p', lotId: pen.id, speciesId, hunger: 100, lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    const a = mk('triceratops'), b = mk('gallimimus');
    startBreeding(ctx, 'p', a.id, b.id, null);
    expect(locksFor(ctx, 'p').dinos.size).toBe(2);

    adminReset(ctx, 'p');

    expect(ctx.db.select().from(schema.breedings).where(eq(schema.breedings.userId, 'p')).all()).toHaveLength(0);
    expect(locksFor(ctx, 'p').dinos.size).toBe(0);
  });
});

describe('adminFastForward', () => {
  it('advances income and starves an assigned dino into escaping', () => {
    getOrCreateUser(ctx, 'p', 'P');   // lastCollectAt = now = 0
    const lot = ctx.db.insert(schema.lots).values({ userId: 'p', type: 'paddock', kind: 'carnivore_paddock', name: 'Pen' }).returning().get();
    ctx.db.insert(schema.dinos).values({ userId: 'p', lotId: lot.id, speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 }).run();
    const escaped = adminFastForward(ctx, 'p', 720);   // 30 days back
    expect(escaped).toBe(1);                            // starved past the escape threshold
    expect(pendingIncome(ctx, 'p')).toBeGreaterThan(0); // income accrued over the elapsed time
    const d = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, 'p')).get()!;
    expect(d.escapedAt).not.toBeNull();
  });
  it('rejects hours outside 1..720', () => {
    expect(() => adminFastForward(ctx, 'p', 0)).toThrow(AdminError);
    expect(() => adminFastForward(ctx, 'p', 721)).toThrow(AdminError);
  });

  // S3 finding: the dinos update shifted lastFedAt but not escapedAt, so a dino that
  // was already settled as escaped BEFORE the fast-forward could resume earning: the
  // shift moves lastCollectAt/hungerZero back while the stamped escapedAt stays put,
  // pulling it back inside the accrual window. Scenario verbatim from the finding: a
  // triceratops fed at t=0 in an undecored herbivore paddock escapes at 40h; the owner
  // collects at t=41h (settleEscapes stamps escapedAt=40h, Collect pays through 40h and
  // a second Collect correctly pays 0); a 24h fast-forward then shifts lastCollectAt
  // 41h->17h and lastFedAt 0h->-24h while escapedAt stays at 40h, so the next Collect's
  // window [17h, min(41h, 40h, 24h)] = [17h, 24h] pays for hours already both escaped
  // AND already collected — a double-pay on top of a dead dino earning at all.
  it('shifts escapedAt along with lastFedAt so a settled-escaped dino cannot resume earning', () => {
    const H = 3_600_000;
    getOrCreateUser(ctx, 'p', 'P');   // lastCollectAt = now = 0
    const lot = ctx.db.insert(schema.lots).values({ userId: 'p', type: 'paddock', kind: 'herbivore_paddock', name: 'Pen' }).returning().get();
    ctx.db.insert(schema.dinos).values({ userId: 'p', lotId: lot.id, speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 }).run();

    ctx.setNow(41 * H);
    settleEscapes(ctx, 'p');
    const dinoRow = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, 'p')).get()!;
    expect(dinoRow.escapedAt).toBe(40 * H);          // sanity: matches the finding's own scenario
    expect(collectIncome(ctx, 'p').amount).toBeGreaterThan(0);   // pays through the escape
    expect(collectIncome(ctx, 'p').amount).toBe(0);              // idempotent — nothing left pending

    adminFastForward(ctx, 'p', 24);   // 24h back

    // The wrong outcome, pre-fix: escapedAt stayed at 40h while lastFedAt/lastCollectAt
    // moved back 24h, reopening a window an already-escaped, already-paid dino could
    // earn against. Fixed: escapedAt shifts by the same amount, so the dino is exactly
    // as escaped (and exactly as fully paid) as it was before the fast-forward.
    expect(collectIncome(ctx, 'p').amount).toBe(0);
  });
});

describe('adminFastForward + breeding', () => {
  function pairing() {
    getOrCreateUser(ctx, 'p', 'P');
    ctx.economy.apply('p', { cash: 500_000 }, 'test', 0);
    buildLot(ctx, 'p', 'gene_lab');
    buildLot(ctx, 'p', 'herbivore_paddock');
    const lot = ctx.db.select().from(schema.lots).all().find((l) => l.kind === 'herbivore_paddock')!;
    const mk = (species: string) => ctx.db.insert(schema.dinos)
      .values({ userId: 'p', speciesId: species, lotId: lot.id, hunger: 100, lastFedAt: 0, hatchedAt: 0 })
      .returning().get();
    return startBreeding(ctx, 'p', mk('triceratops').id, mk('gallimimus').id, null);
  }

  // The reported bug: the scheduler timer that ANNOUNCES a pairing is shifted
  // (timers.firesAt), but breedings.readyAt was not — so fast-forward delivered the
  // "breeding ready" notification while /breed claim still rejected it.
  it('advances a pairing past its ready time so it can actually be claimed', () => {
    const br = pairing();
    expect(br.readyAt).toBe(BREED_MS.common);   // 30 min out from now = 0

    adminFastForward(ctx, 'p', 1);              // 1 h back, comfortably past it

    const row = ctx.db.select().from(schema.breedings).where(eq(schema.breedings.id, br.id)).get()!;
    expect(row.readyAt).toBeLessThanOrEqual(ctx.now());
    expect(row.startedAt).toBe(br.startedAt - 3_600_000);   // duration preserved, not just readyAt
    expect(() => claimBreeding(ctx, 'p', br.id)).not.toThrow();
  });

  it('leaves an already-claimed pairing alone', () => {
    const br = pairing();
    ctx.db.update(schema.breedings).set({ claimedAt: 123 }).where(eq(schema.breedings.id, br.id)).run();

    adminFastForward(ctx, 'p', 5);

    const row = ctx.db.select().from(schema.breedings).where(eq(schema.breedings.id, br.id)).get()!;
    expect(row.readyAt).toBe(br.readyAt);       // history, not a live timer
    expect(row.claimedAt).toBe(123);
  });

  it('does not touch another player’s pairing', () => {
    const br = pairing();
    getOrCreateUser(ctx, 'other', 'Other');

    adminFastForward(ctx, 'other', 10);

    const row = ctx.db.select().from(schema.breedings).where(eq(schema.breedings.id, br.id)).get()!;
    expect(row.readyAt).toBe(br.readyAt);
  });
});

describe('adminFastForward + trades', () => {
  it('expires a pending trade and releases the escrow it held', () => {
    getOrCreateUser(ctx, 'o', 'O');
    getOrCreateUser(ctx, 't', 'T');
    ctx.db.update(schema.users).set({ parkRating: TRADE_MIN_RATING }).run();
    const dino = ctx.db.insert(schema.dinos)
      .values({ userId: 'o', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 }).returning().get();
    createTrade(ctx, 'o', 't', { dinoIds: [dino.id], eggIds: [], cash: 0, foods: {} }, { dinoIds: [], eggIds: [], cash: 0, foods: {} });
    expect(locksFor(ctx, 'o').dinos.has(dino.id)).toBe(true);

    // locksFor evaluates expiry at read time against createdAt, so shifting createdAt
    // is what makes elapsed time release the escrow — exactly as a real 25 h would.
    adminFastForward(ctx, 'o', TRADE_EXPIRY_MS / 3_600_000 + 1);

    expect(locksFor(ctx, 'o').dinos.has(dino.id)).toBe(false);
  });
});

async function run(user: string, sub: string, options: Record<string, string | number>) {
  const cmd = fakeCommand({ name: 'admin', sub, user, options });
  await adminModule.commands[0].execute(ctx, cmd.asChatInput());
  return cmd;
}

describe('admin module', () => {
  it('blocks a non-owner and mutates nothing', async () => {
    getOrCreateUser(ctx, 't', 'T');
    const cmd = await run('mallory', 'give', { user: 't', cash: 5000 });
    expect((cmd.replies[0] as { content: string }).content).toContain('Owner only');
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 't')).get()!.cash).toBe(500);
  });
  it('owner give adds the cash', async () => {
    const absent = await run('owner', 'give', { user: 't', cash: 250 });
    expect(absent.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('open their own park') });
    expect(ctx.db.select().from(schema.users).all()).toEqual([]);
    expect(ctx.db.select().from(schema.txLog).all()).toEqual([]);
    getOrCreateUser(ctx, 't', 'T');
    await run('owner', 'give', { user: 't', cash: 250 });
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 't')).get()!.cash).toBe(750);
  });
  it('inspect returns an ephemeral embed with the player state', async () => {
    getOrCreateUser(ctx, 't', 'T');           // 500 cash by default
    adminGive(ctx, 't', { cash: 777 });  // -> 1277
    const cmd = await run('owner', 'inspect', { user: 't' });
    const reply = cmd.replies[0] as { embeds: Array<{ data: { fields: Array<{ value: string }> } }>; flags?: number };
    expect(reply.embeds).toHaveLength(1);
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    const values = reply.embeds[0].data.fields.map((f) => f.value).join(' ');
    expect(values).toContain('1277');   // cash field reflects the real state
  });
  it('reset requires the confirm to equal the target id', async () => {
    getOrCreateUser(ctx, 't', 'T');
    adminGive(ctx, 't', { cash: 9000 });
    const bad = await run('owner', 'reset', { user: 't', confirm: 'wrong' });
    expect((bad.replies[0] as { content: string }).content).toContain('confirm');
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 't')).get()!.cash).toBe(9500);
    await run('owner', 'reset', { user: 't', confirm: 't' });
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 't')).get()!.cash).toBe(500);
  });
  it('reset on a player with no park aborts cleanly', async () => {
    const cmd = await run('owner', 'reset', { user: 'ghost', confirm: 'ghost' });
    expect((cmd.replies[0] as { content: string }).content).toContain('no park to reset');
  });
  it('/admin give rejects half-set food pairing', async () => {
    const ctx = makeCtx();
    const cmd = adminModule.commands[0];
    const i = fakeCommand({ name: 'admin', sub: 'give', user: 'owner', options: { user: 'target', 'food-item': 'ferns' } });
    await cmd.execute(ctx, i.asChatInput());
    expect(replyText(i.replies[0])).toContain('Set both food-item and food-qty');
  });
});

describe('owner fast-forward previews', () => {
  async function open() {
    const i = fakeCommand({ name: 'admin', sub: 'fast-forward', user: 'owner', options: { user: 'target', hours: 24 } });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    const payload = i.replies[0] as { flags: number };
    expect(i.deferOpts).toContainEqual({ flags: MessageFlags.Ephemeral });
    const token = JSON.stringify(payload).match(/admin:time:([a-f0-9-]+):apply/)![1];
    return { text: replyText(payload), id: (action: string) => `admin:time:${token}:${action}` };
  }
  async function click(id: string, user = 'owner') {
    const b = fakeButton({ customId: id, user, componentIds: [id] });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    return replyText(b.replies[0]);
  }
  function seed() {
    for (const id of ['target', 'peer']) getOrCreateUser(ctx, id, id);
    ctx.db.insert(schema.trades).values({ fromUser: 'peer', toUser: 'target', createdAt: 0,
      offer: { dinoIds: [], eggIds: [], foods: {}, cash: 1 }, request: { dinoIds: [], eggIds: [], foods: {}, cash: 2 } }).run();
    for (let n = 0; n < 7; n++) ctx.db.insert(schema.duels).values({ challengerId: 'target', defenderId: 'peer',
      mode: 'ghost', result: 'draw', eloDelta: 0, createdAt: n }).run();
  }
  const clock = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'target')).get()?.lastCollectAt;

  it('keeps one practice cutoff if a timer expires during the confirmed clock change', async () => {
    for (const id of ['target', 'peer']) getOrCreateUser(ctx, id, id);
    ctx.db.insert(schema.practiceCooldowns).values({ challengerId: 'target', defenderId: 'peer', until: 1 }).run();
    const preview = await open();
    expect(preview.text).toContain('1 practice cooldown');
    // Advance the injected clock after preview validation, at the first park write.
    ctx.db.$client.function('tick', () => { ctx.setNow(1); return 1; });
    ctx.db.$client.exec('CREATE TRIGGER cross_deadline AFTER UPDATE OF last_collect_at_ms ON users BEGIN SELECT tick(); END');
    expect(await click(preview.id('apply'))).toContain('Fast-forwarded');
    expect(ctx.now()).toBe(1);
    expect(ctx.db.select().from(schema.practiceCooldowns).get()?.until).toBe(1 - DAY_MS);
    expect(ctx.db.select().from(schema.ownerActions).get()?.changes['Practice timers shifted']).toBe(1);
  });

  it('rechecks practice timers and shifts them separately from ranked records', async () => {
    for (const id of ['target', 'peer']) getOrCreateUser(ctx, id, id);
    const old = await open();
    ctx.db.insert(schema.practiceCooldowns).values({ challengerId: 'peer', defenderId: 'target', until: 12345 }).run();
    expect(await click(old.id('apply'))).toContain('fresh preview');
    expect(clock()).toBe(0);
    const p = await open();
    expect(p.text).toContain('1 practice cooldown');
    expect(p.text).not.toContain('peer');
    await click(p.id('apply'));
    expect(ctx.db.select().from(schema.practiceCooldowns).get()?.until).toBe(12345 - DAY_MS);
    expect(ctx.db.select().from(schema.ownerActions).get()?.changes['Practice timers shifted']).toBe(1);
    expect(ctx.db.select().from(schema.duels).all()).toEqual([]);
  });

  it('expires ranked cards only on confirmed clock changes, once per preview', async () => {
    getOrCreateUser(ctx, 'target', 'Target');
    const key = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'target')).get()!.duelInstance;
    const cancelled = await open();
    expect(cancelled.text).toContain('Open ranked challenges involving this park will expire');
    await click(cancelled.id('cancel'));
    expect(key()).toBeNull();
    const confirmed = await open();
    await click(confirmed.id('apply'), 'peer');
    expect(key()).toBeNull();
    await click(confirmed.id('apply'));
    const rotated = key();
    expect(rotated).toBeTruthy();
    await click(confirmed.id('apply'));
    expect(key()).toEqual(rotated);
  });

  it('pages through both parties’ changes privately and applies once even on a repeated click', async () => {
    seed();
    const p = await open();
    expect(p.text).toContain('Trade #1 with <@peer> expires <t:86400:f> → <t:0:f>');
    expect(p.text).toContain('7 duel records');
    expect(p.text).toContain('free daily offer slots for their senders');
    expect(await click(p.id('1'))).toContain('Duel #7 with <@peer>');
    await click(p.id('apply'), 'peer');
    expect(clock()).toBe(0);
    expect(ctx.db.select().from(schema.trades).get()?.createdAt).toBe(0);
    const result = await click(p.id('apply'));
    expect(result).toContain('Fast-forwarded');
    expect(await click(p.id('apply'))).toBe(result);
    expect(clock()).toBe(-DAY_MS);
    expect(ctx.db.select().from(schema.trades).get()?.createdAt).toBe(-DAY_MS);
    expect(ctx.db.select().from(schema.duels).all().map(d => d.createdAt)).toEqual(Array.from({ length: 7 }, (_, n) => n - DAY_MS));
  });

  it('shows a private explanation and creates no park or preview for an absent player', async () => {
    const i = fakeCommand({ name: 'admin', sub: 'fast-forward', user: 'owner', options: { user: 'target', hours: 1 } });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    expect(i.deferOpts).toContainEqual({ flags: MessageFlags.Ephemeral });
    expect(i.replies[0]).toMatchObject({ content: expect.stringContaining('open their own park'), components: [] });
    expect(() => adminFastForward(ctx, 'target', 1)).toThrow(/open their own park/);
    expect(clock()).toBeUndefined();
    expect(ctx.db.select().from(schema.foodInventory).all()).toEqual([]);
  });

  it.each([false, true])('a preview cannot advance a deleted or reopened park (reopened: %s)', async reopened => {
    getOrCreateUser(ctx, 'target', 'Target');
    const preview = await open();
    expect(resolveDeletion(ctx, 'target', beginDeletion(ctx, 'target')!, true)).toBe('deleted');
    if (reopened) getOrCreateUser(ctx, 'target', 'New park');
    const result = await click(preview.id('apply'));
    expect(result).toMatch(reopened ? /fresh preview/ : /open their own park/);
    expect(clock()).toBe(reopened ? 0 : undefined);
  });

  it('keeps clock preview failures and stale controls out of persistent logs', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const cmd = fakeCommand({ name: 'admin', sub: 'fast-forward', user: 'owner', options: { user: 'missing', hours: 1 } }).asChatInput();
      cmd.editReply = async () => { throw new Error('private-response-marker'); };
      await routeInteraction(ctx, testRegistry, cmd);
      expect(error).toHaveBeenCalledWith({ operation: 'admin.fast-forward' }, 'interaction handling failed');
      const stale = fakeButton({ customId: 'admin:time:private-control-marker:apply', user: 'owner', componentIds: [] });
      await routeInteraction(ctx, testRegistry, stale.asInteraction());
      expect(warn).toHaveBeenCalledWith({ operation: 'admin.fast-forward', stage: 'stale-control' }, 'component id not present on its message');
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('closes page navigation after a same-instant park replacement', async () => {
    getOrCreateUser(ctx, 'target', 'Original');
    const p = await open();
    expect(resolveDeletion(ctx, 'target', beginDeletion(ctx, 'target')!, true)).toBe('deleted');
    getOrCreateUser(ctx, 'target', 'Replacement');
    expect(await click(p.id('0'))).toContain('fresh preview');
    expect(clock()).toBe(0);
  });

  it('requires another preview after a same-instant reset of an empty park', async () => {
    getOrCreateUser(ctx, 'target', 'Target');
    const p = await open();
    adminReset(ctx, 'target');
    expect(await click(p.id('apply'))).toContain('fresh preview');
    expect(clock()).toBe(0);
  });

  it('leaves owner gameplay hooks and stored name untouched when opening and cancelling a preview', async () => {
    getOrCreateUser(ctx, 'owner', 'Stored name');
    const i = fakeCommand({ name: 'admin', sub: 'fast-forward', user: 'owner', options: { user: 'owner', hours: 1 } });
    let hookCalls = 0;
    const hooks = { preDispatch: () => { hookCalls++; }, postDispatch: async () => { hookCalls++; } };
    await routeInteraction(ctx, testRegistry, i.asInteraction(), hooks);
    const id = JSON.stringify(i.replies[0]).match(/admin:time:[a-f0-9-]+:cancel/)![0];
    const b = fakeButton({ customId: id, user: 'owner', componentIds: [id] });
    await routeInteraction(ctx, testRegistry, b.asInteraction(), hooks);
    expect(replyText(b.replies[0])).toContain('Cancelled');
    expect(ctx.db.select().from(schema.users).get()?.displayName).toBe('Stored name');
    expect(hookCalls).toBe(0);
  });

  it.each(['trade', 'duel'])('rejects a changed %s before moving personal timers', async kind => {
    seed();
    const p = await open();
    if (kind === 'trade') ctx.db.update(schema.trades).set({ status: 'accepted' }).run();
    else ctx.db.update(schema.duels).set({ createdAt: 99 }).run();
    expect(await click(p.id('apply'))).toContain('fresh preview');
    expect(clock()).toBe(0);
  });

  it('invalidates a replaced, cancelled or expired confirmation for an existing park', async () => {
    getOrCreateUser(ctx, 'target', 'Target');
    const replaced = await open();
    const cancelled = await open();
    expect(await click(replaced.id('apply'))).toContain('closed');
    await click(cancelled.id('cancel'));
    expect(await click(cancelled.id('apply'))).toContain('Cancelled');
    const expired = await open();
    ctx.setNow(300_000);
    expect(await click(expired.id('apply'))).toContain('expired');
    expect(clock()).toBe(0);
    const current = await open();
    expect(await click(current.id('apply'))).toContain('Fast-forwarded');
    expect(clock()).toBe(-DAY_MS);
  });

  it('closes a changed history page before revealing or applying it', async () => {
    seed();
    const p = await open();
    ctx.db.update(schema.duels).set({ createdAt: 99 }).where(eq(schema.duels.id, 7)).run();
    expect(await click(p.id('1'))).toContain('page changed');
    expect(await click(p.id('apply'))).toContain('fresh preview');
    expect(clock()).toBe(0);
  });

  it('expires after five elapsed minutes even when the park clock stands still', async () => {
    getOrCreateUser(ctx, 'target', 'Target');
    vi.useFakeTimers();
    try {
      const p = await open();
      vi.advanceTimersByTime(300_000);
      expect(await click(p.id('apply'))).toContain('expired');
      expect(clock()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each(['page', 'apply', 'expiry'])('rechecks a queued %s when its Discord edit starts', async action => {
    seed();
    const p = await open();
    const id = p.id('0');
    const earlier = fakeButton({ customId: id, user: 'owner', componentIds: [id], messageId: 'queue' }).asInteraction();
    if (!earlier.isButton()) throw new Error('button fixture');
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const original = earlier.editReply.bind(earlier);
    earlier.editReply = async payload => { await held; return original(payload); };
    const first = routeInteraction(ctx, testRegistry, earlier);
    await new Promise<void>(resolve => setImmediate(resolve));
    const nextId = p.id(action === 'apply' ? 'apply' : '1');
    const next = fakeButton({ customId: nextId, user: 'owner', componentIds: [nextId], messageId: 'queue' });
    const queued = routeInteraction(ctx, testRegistry, next.asInteraction());
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      if (action === 'page') {
        expect(resolveDeletion(ctx, 'peer', beginDeletion(ctx, 'peer')!, true)).toBe('deleted');
      } else {
        expect(clock()).toBe(action === 'apply' ? -DAY_MS : 0);
        ctx.setNow(300_001);
      }
    } finally {
      release();
      await Promise.all([first, queued]);
    }
    const result = replyText(next.replies[0]);
    expect(result).toContain(action === 'page' ? 'page changed' : action === 'apply' ? 'Fast-forwarded' : 'expired');
    if (action === 'expiry') {
      ctx.setNow(0);
      expect(await click(p.id('apply'))).toContain('preview is closed');
      expect(clock()).toBe(0);
    }
    expect(result).not.toContain('<@peer>');
  });

  it('closes a replaced message after its in-flight page edit completes', async () => {
    seed();
    const a = await open();
    const id = a.id('1');
    const button = fakeButton({ customId: id, user: 'owner', componentIds: [id], messageId: 'old-preview' }).asInteraction();
    if (!button.isButton()) throw new Error('button fixture');
    let release!: () => void;
    let started!: () => void;
    const start = new Promise<void>(resolve => { started = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const order: string[] = [];
    const originalEdit = button.editReply.bind(button);
    button.editReply = async payload => {
      started(); await hold;
      const msg = await originalEdit(payload); order.push('page'); return msg;
    };
    const paging = routeInteraction(ctx, testRegistry, button);
    await start;
    const b = await open();
    const stale = a.id('apply');
    const oldClick = fakeButton({ customId: stale, user: 'owner', componentIds: [stale], messageId: 'old-preview' });
    const oldInteraction = oldClick.asInteraction();
    if (!oldInteraction.isButton()) throw new Error('button fixture');
    const close = oldInteraction.editReply.bind(oldInteraction);
    oldInteraction.editReply = payload => { order.push('closed'); return close(payload); };
    const closing = routeInteraction(ctx, testRegistry, oldInteraction);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(oldInteraction.deferred).toBe(true);
    expect(order).toEqual([]);
    release();
    await Promise.all([paging, closing]);
    expect(order).toEqual(['page', 'closed']);
    expect(oldClick.replies[0]).toMatchObject({ content: expect.stringContaining('preview is closed'), components: [] });
    expect(clock()).toBe(0);
    expect(await click(b.id('apply'))).toContain('Fast-forwarded');
  });

  it('checks monotonic elapsed time before writing even if the wall clock rolled back', async () => {
    const elapsed = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      seed();
      const p = await open();
      ctx.setNow(-100);
      elapsed.mockReturnValueOnce(299_999).mockReturnValueOnce(299_999).mockReturnValue(300_000);
      expect(await click(p.id('apply'))).toContain('expired');
      expect(clock()).toBe(0);
    } finally { elapsed.mockRestore(); }
  });

  it('checks expiry again immediately before writing after validation', async () => {
    seed();
    const p = await open();
    let reads = 0;
    ctx.now = () => ++reads >= 3 ? 300_000 : 299_999;
    expect(await click(p.id('apply'))).toContain('expired');
    expect(clock()).toBe(0);
  });

  it('rolls the entire change back on a failed duel update', async () => {
    seed();
    const p = await open();
    ctx.db.$client.exec("CREATE TRIGGER reject_clock BEFORE UPDATE ON duels BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    expect(await click(p.id('apply'))).toContain('rolled back');
    expect(clock()).toBe(0);
    expect(ctx.db.select().from(schema.trades).get()?.createdAt).toBe(0);
  });

  it('keeps the committed outcome available after Discord loses the confirmation edit', async () => {
    seed();
    const p = await open();
    const id = p.id('apply');
    const b = fakeButton({ customId: id, user: 'owner', componentIds: [id] }).asInteraction();
    if (!b.isButton()) throw new Error('button fixture');
    b.editReply = async () => { throw new Error('fixture'); };
    await routeInteraction(ctx, testRegistry, b);
    expect(await click(id)).toContain('Fast-forwarded');
    expect(clock()).toBe(-DAY_MS);
    expect(resolveDeletion(ctx, 'target', beginDeletion(ctx, 'target')!, true)).toBe('deleted');
    expect(await click(id)).not.toContain('<@target>');
    getOrCreateUser(ctx, 'target', 'Reopened');
    expect(await click(id)).toContain('fresh preview');
    ctx.setNow(300_001);
    expect(await click(id)).toContain('expired');
  });
});

describe('adminFastForward + energy', () => {
  it('shifts energyUpdatedAt back so regeneration becomes visible', () => {
    getOrCreateUser(ctx, 'p', 'P');
    ctx.db.update(schema.users).set({ energy: 2, energyUpdatedAt: ctx.now() })
      .where(eq(schema.users.discordId, 'p')).run();
    adminFastForward(ctx, 'p', 1);   // 1 h back = 6 regen ticks at 10 min each
    const u = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'p')).get()!;
    expect(u.energyUpdatedAt).toBe(-3_600_000);
    expect(settleEnergy(u.energy, u.energyUpdatedAt, ctx.now()).energy).toBe(8);   // 2 + 6
  });
});

describe('adminReset + battles', () => {
  it('restores full energy and deletes battle progress', () => {
    getOrCreateUser(ctx, 'p', 'P');
    ctx.setNow(50_000);
    ctx.db.update(schema.users).set({ energy: 1, energyUpdatedAt: 7 })
      .where(eq(schema.users.discordId, 'p')).run();
    ctx.db.insert(schema.battleProgress).values({
      userId: 'p', stageId: 'coastal_dig_1', stars: 2, firstClearedAt: 5, attempts: 4,
    }).run();
    adminReset(ctx, 'p');
    const u = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'p')).get()!;
    expect(u.energy).toBe(ENERGY_CAP);
    expect(u.energyUpdatedAt).toBe(50_000);
    expect(ctx.db.select().from(schema.battleProgress)
      .where(eq(schema.battleProgress.userId, 'p')).all()).toHaveLength(0);
  });
});

describe('adminReset + daily loop', () => {
  it('wipes stats, quest board and achievement claims, zeroes streak columns, and leaves other users untouched', () => {
    getOrCreateUser(ctx, 'p', 'P');
    getOrCreateUser(ctx, 'other', 'O');
    const dayKey = dayKeyUTC(ctx.now());

    ctx.db.insert(schema.userStats).values({ userId: 'p', stat: 'dinos_fed', value: 5 }).run();
    ctx.db.insert(schema.dailyQuests)
      .values({ userId: 'p', dayKey, slot: 0, questId: 'feed_3', baseline: 0, target: 3 }).run();
    ctx.db.insert(schema.achievementClaims)
      .values({ userId: 'p', trackId: 'dinos_fed', tier: 0, claimedAt: ctx.now() }).run();
    ctx.db.update(schema.users)
      .set({ questStreak: 5, questStreakBest: 14, questChestDays: 20, lastQuestClaimAt: 12_345 })
      .where(eq(schema.users.discordId, 'p')).run();

    ctx.db.insert(schema.questChestDates).values([{ userId: 'p', dayKey }, { userId: 'other', dayKey }]).run();

    // Same fixtures for a second user, to prove reset never crosses accounts.
    ctx.db.insert(schema.userStats).values({ userId: 'other', stat: 'dinos_fed', value: 9 }).run();
    ctx.db.insert(schema.dailyQuests)
      .values({ userId: 'other', dayKey, slot: 0, questId: 'feed_3', baseline: 0, target: 3 }).run();
    ctx.db.insert(schema.achievementClaims)
      .values({ userId: 'other', trackId: 'dinos_fed', tier: 0, claimedAt: ctx.now() }).run();
    ctx.db.update(schema.users)
      .set({ questStreak: 2, questStreakBest: 7, lastQuestClaimAt: 999 })
      .where(eq(schema.users.discordId, 'other')).run();

    adminReset(ctx, 'p');

    expect(ctx.db.select().from(schema.userStats).where(eq(schema.userStats.userId, 'p')).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, 'p')).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.achievementClaims).where(eq(schema.achievementClaims.userId, 'p')).all()).toHaveLength(0);
    const p = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'p')).get()!;
    expect(p.questStreak).toBe(0);
    expect(p.questStreakBest).toBe(0);
    expect(p.questChestDays).toBe(0);
    expect(ctx.db.select().from(schema.questChestDates).where(eq(schema.questChestDates.userId, p.discordId)).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.questChestDates).where(eq(schema.questChestDates.userId, 'other')).all()).toHaveLength(1);
    expect(p.lastQuestClaimAt).toBe(0);

    // Other user's rows and streak columns are provably untouched.
    expect(ctx.db.select().from(schema.userStats).where(eq(schema.userStats.userId, 'other')).all()).toHaveLength(1);
    expect(ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, 'other')).all()).toHaveLength(1);
    expect(ctx.db.select().from(schema.achievementClaims).where(eq(schema.achievementClaims.userId, 'other')).all()).toHaveLength(1);
    const other = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'other')).get()!;
    expect(other.questStreak).toBe(2);
    expect(other.questStreakBest).toBe(7);
    expect(other.lastQuestClaimAt).toBe(999);
  });
});

describe('adminFastForward + daily loop', () => {
  it('shifts a claimed lastQuestClaimAt back by the elapsed time', () => {
    getOrCreateUser(ctx, 'p', 'P');
    ctx.db.update(schema.users).set({ lastQuestClaimAt: 30 * 3_600_000 })
      .where(eq(schema.users.discordId, 'p')).run();
    adminFastForward(ctx, 'p', 26);
    const u = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'p')).get()!;
    expect(u.lastQuestClaimAt).toBe(4 * 3_600_000);   // 30h - 26h
  });

  it('leaves a never-claimed lastQuestClaimAt at 0 while the other users columns still shift', () => {
    getOrCreateUser(ctx, 'p', 'P');   // lastQuestClaimAt defaults to 0; lastCollectAt = ctx.now() = 0
    adminFastForward(ctx, 'p', 26);
    const u = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'p')).get()!;
    expect(u.lastQuestClaimAt).toBe(0);
    expect(u.lastCollectAt).toBe(-26 * 3_600_000);   // unrelated column still shifts unguarded
  });

  it('never touches daily_quests rows: dayKey stays exactly what it was', () => {
    getOrCreateUser(ctx, 'p', 'P');
    const dayKey = dayKeyUTC(ctx.now());
    ctx.db.insert(schema.dailyQuests)
      .values({ userId: 'p', dayKey, slot: 0, questId: 'feed_3', baseline: 0, target: 3 }).run();
    adminFastForward(ctx, 'p', 26);
    const row = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, 'p')).get()!;
    expect(row.dayKey).toBe(dayKey);
  });

  it('streak continuity: a claim, a 24h fast-forward, and a second claim on the same board tick the streak to 2', () => {
    // nowMs starts an hour into day 1 (not exactly DAY_MS, and not 0): lastQuestClaimAt's
    // "never claimed" sentinel is literal 0 (see tests/daily-claim.test.ts), and a claim
    // exactly at ms=0 OR a fast-forward that lands exactly back on 0 would both collide
    // with it and read as "never claimed" instead of "claimed yesterday".
    const ctx = makeCtx({ nowMs: DAY_MS + 3_600_000 });
    getOrCreateUser(ctx, 'p', 'P');
    Object.assign(ctx.config.modules, { daily: true, expeditions: true, hatchery: true });
    rollDailyQuests(ctx, 'p');
    const dayKey = dayKeyUTC(ctx.now());
    const rows = ctx.db.select().from(schema.dailyQuests)
      .where(and(eq(schema.dailyQuests.userId, 'p'), eq(schema.dailyQuests.dayKey, dayKey))).all();
    expect(rows).toHaveLength(3);   // this fixture can dig and hatch

    const [first, second] = rows;
    const firstDef = QUESTS.find((q) => q.id === first.questId)!;
    track(ctx, 'p', firstDef.stat, (first.target as number) - first.baseline);   // complete only 1 of 3

    const claim1 = claimQuests(ctx, 'p');
    expect(claim1.claimed).toHaveLength(1);
    expect(claim1.streak).toBe(1);
    expect(claim1.ticked).toBe(true);

    adminFastForward(ctx, 'p', 24);   // same dayKey -> no re-roll, still today's board

    const rowsAfterShift = ctx.db.select().from(schema.dailyQuests)
      .where(and(eq(schema.dailyQuests.userId, 'p'), eq(schema.dailyQuests.dayKey, dayKey))).all();
    expect(rowsAfterShift).toHaveLength(3);

    const secondDef = QUESTS.find((q) => q.id === second.questId)!;
    track(ctx, 'p', secondDef.stat, (second.target as number) - second.baseline);   // complete a second quest

    const claim2 = claimQuests(ctx, 'p');
    expect(claim2.claimed).toHaveLength(1);
    expect(claim2.claimed[0].def.id).toBe(second.questId);
    expect(claim2.ticked).toBe(true);
    expect(claim2.streak).toBe(2);   // the shifted anchor reads as yesterday
  });
});

it('adminReset deletes alert records but preserves an explicit mute', async () => {
  const ctx = makeCtx();
  ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
  ctx.db.update(schema.users).set({ alertsEnabled: false })
    .where(eq(schema.users.discordId, 'u1')).run();
  ctx.db.insert(schema.alertsSent).values({
    userId: 'u1', kind: 'escape', refId: 1, tier: 'heads_up', firedForMs: 5, sentAt: 5,
  }).run();

  adminReset(ctx, 'u1');

  // Reset must clear every table the feature reads — the breedings/user_stats lesson.
  expect(ctx.db.select().from(schema.alertsSent).all()).toHaveLength(0);
  // But NOT the mute: it is communication consent, not progress. Un-muting a player who
  // explicitly opted out would be a reset that talks to them again without asking.
  expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!.alertsEnabled).toBe(false);
});

it('adminFastForward does not shift alert records, which is what lets it force an alert', () => {
  // Shifting lastFedAt moves escapeAt; firedForMs then stops matching and the next sweep
  // alerts. Shifting the record too would keep them in lockstep and force nothing.
  const ctx = makeCtx({ nowMs: 100 * 3_600_000 });
  ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: ctx.now(), createdAt: 0 }).run();
  ctx.db.insert(schema.alertsSent).values({
    userId: 'u1', kind: 'income_cap', refId: 0, tier: '', firedForMs: 5, sentAt: 5,
  }).run();
  adminFastForward(ctx, 'u1', 24);
  const row = ctx.db.select().from(schema.alertsSent).all()[0];
  expect(row.firedForMs).toBe(5);
  expect(row.sentAt).toBe(5);
});

it('reset clears the species-seen record', () => {
  getOrCreateUser(ctx, 'u1', 'U1');
  recordSpeciesSeen(ctx, 'u1', 'triceratops');
  adminReset(ctx, 'u1');
  expect(seenSpecies(ctx, 'u1').size).toBe(0);
});

it('fast-forward leaves first_at_ms alone', () => {
  getOrCreateUser(ctx, 'u1', 'U1');
  ctx.setNow(10 * 3_600_000);
  recordSpeciesSeen(ctx, 'u1', 'triceratops');
  const before = firstSeenAt(ctx, 'u1', 'triceratops');
  adminFastForward(ctx, 'u1', 48);
  expect(firstSeenAt(ctx, 'u1', 'triceratops')).toBe(before);
});

it('reset deletes duel rows on BOTH sides and restores the rating and squad', () => {
  getOrCreateUser(ctx, 'u1', 'U1');
  getOrCreateUser(ctx, 'u2', 'U2');
  ctx.db.insert(schema.duels)
    .values({ challengerId: 'u1', defenderId: 'u2', mode: 'ghost', result: 'win', eloDelta: 16, createdAt: 0 }).run();
  ctx.db.insert(schema.duels)
    .values({ challengerId: 'u2', defenderId: 'u1', mode: 'live', result: 'loss', eloDelta: -9, createdAt: 0 }).run();
  ctx.db.update(schema.users).set({ duelRating: 1300, duelSquad: [7, 8] })
    .where(eq(schema.users.discordId, 'u1')).run();

  adminReset(ctx, 'u1');

  expect(ctx.db.select().from(schema.duels).all()).toEqual([]);
  const row = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!;
  expect(row.duelRating).toBe(DUEL_START_RATING);
  expect(row.duelSquad).toEqual([]);
});

it('fast-forward shifts the duel log so a pair cooldown can lapse', () => {
  getOrCreateUser(ctx, 'u1', 'U1');
  getOrCreateUser(ctx, 'u2', 'U2');
  ctx.setNow(10 * 3_600_000);
  ctx.db.insert(schema.duels).values({
    challengerId: 'u1', defenderId: 'u2', mode: 'ghost', result: 'win', eloDelta: 16, createdAt: ctx.now(),
  }).run();
  expect(cooldownUntil(ctx, 'u1', 'u2')).not.toBeNull();
  adminFastForward(ctx, 'u1', DUEL_PAIR_COOLDOWN_MS / 3_600_000 + 1);
  expect(cooldownUntil(ctx, 'u1', 'u2')).toBeNull();
});

it('wipes every season row and claim, including past seasons, and leaves other users alone', () => {
  ctx.setNow(690 * 30 * 86_400_000);   // SEASON_EPOCH is 690
  getOrCreateUser(ctx, 'p', 'P');
  getOrCreateUser(ctx, 'other', 'O');
  for (const uid of ['p', 'other']) {
    ctx.db.insert(schema.seasonProgress)
      .values({ userId: uid, seasonIndex: 689, baselines: {}, headStart: 0, badgeAt: 1, createdAt: 0 }).run();
    ctx.db.insert(schema.seasonProgress)
      .values({ userId: uid, seasonIndex: 690, baselines: {}, headStart: 0, createdAt: 0 }).run();
    // A past-season claim, matching the badged past-season progress row above, so the
    // claims delete is proven unscoped by season the same way the progress delete is —
    // not just proven for whichever season happens to be current.
    ctx.db.insert(schema.seasonClaims)
      .values({ userId: uid, seasonIndex: 689, rung: 0, claimedAt: 0 }).run();
    ctx.db.insert(schema.seasonClaims)
      .values({ userId: uid, seasonIndex: 690, rung: 0, claimedAt: 0 }).run();
  }
  adminReset(ctx, 'p');
  expect(ctx.db.select().from(schema.seasonProgress)
    .where(eq(schema.seasonProgress.userId, 'p')).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.seasonClaims)
    .where(eq(schema.seasonClaims.userId, 'p')).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.seasonProgress)
    .where(eq(schema.seasonProgress.userId, 'other')).all()).toHaveLength(2);
  expect(ctx.db.select().from(schema.seasonClaims)
    .where(eq(schema.seasonClaims.userId, 'other')).all()).toHaveLength(2);
});

it('adminFastForward leaves season rows untouched — it cannot move the UTC calendar', () => {
  ctx.setNow(690 * 30 * 86_400_000);   // SEASON_EPOCH is 690
  getOrCreateUser(ctx, 'p', 'P');
  rollSeason(ctx, 'p');
  const before = ctx.db.select().from(schema.seasonProgress)
    .where(eq(schema.seasonProgress.userId, 'p')).get()!;
  adminFastForward(ctx, 'p', 48);
  const after = ctx.db.select().from(schema.seasonProgress)
    .where(eq(schema.seasonProgress.userId, 'p')).get()!;
  expect(after.seasonIndex).toBe(before.seasonIndex);
  expect(after.createdAt).toBe(before.createdAt);
});

it('adminReset clears attractions, milestone claims and the attendance high-water', () => {
  const ctx = makeCtx();
  getOrCreateUser(ctx, 'u1', 'Reg');
  ctx.db.insert(schema.attractions).values({
    userId: 'u1', kind: 'gift_shop', level: 2, builtAt: 0,
  }).run();
  ctx.db.insert(schema.attendanceClaims).values({
    userId: 'u1', milestone: 200, claimedAt: 0,
  }).run();
  ctx.db.update(schema.users).set({ attendanceHighWater: 900 })
    .where(eq(schema.users.discordId, 'u1')).run();

  adminReset(ctx, 'u1');

  expect(ctx.db.select().from(schema.attractions).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.users).all()[0].attendanceHighWater).toBe(0);
});

// Reads one row's own rendered line out of the embed description — never the whole
// JSON blob. A whole-blob substring match (the shape this replaced) is satisfied by an
// implementation that stamps "already reversed" on EVERY row, or by a reversal row's own
// "reverses #N" text standing in for the charge's presence — exactly the confusion this
// feature exists to prevent. Matching per-line is what actually pins which row a mark
// belongs to.
function lineFor(
  ctx: ReturnType<typeof makeCtx>, targetId: string, page: number, id: number, showAll = false,
): string {
  const description = ledgerPayload(ctx, targetId, page, showAll).embeds[0].data.description!;
  return description.split('\n').find((l) => l.startsWith(`\`#${id}\``))!;
}

/** The rendered id of every row on one page, in order. undefined for a row that is not listed. */
function idsOn(ctx: ReturnType<typeof makeCtx>, targetId: string, page: number, showAll = false): number[] {
  const description = ledgerPayload(ctx, targetId, page, showAll).embeds[0].data.description!;
  return description.split('\n')
    .map((l) => /^`#(\d+)`/.exec(l)?.[1]).filter((n): n is string => n !== undefined).map(Number);
}

/** The footer text of one rendered ledger page. */
function footerOf(ctx: ReturnType<typeof makeCtx>, targetId: string, page: number, showAll = false): string {
  return ledgerPayload(ctx, targetId, page, showAll).embeds[0].data.footer!.text;
}

describe('/admin ledger', () => {
  it('fetches only one page of full receipts and preserves all movement combinations', () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    const log = schema.txLog;
    for (const reason of ['collect', 'admin:reset', FEED_BATCH_REASON, FEED_REFUND_REASON]) {
      for (const cashDelta of [0, 1]) for (const shardsDelta of [0, -1]) {
        for (const foodId of [null, 'ferns']) for (const foodDelta of [0, 2]) {
          ctx.db.insert(log).values({ userId: 'u1', reason, cashDelta, shardsDelta, foodId, foodDelta, createdAt: 1 }).run();
        }
      }
    }
    const rows = ctx.db.select().from(log).orderBy(log.id).all().reverse();
    const filtered = rows.filter(row => row.reason === 'admin:reset' || !movedNothing(row));
    const prepare = vi.spyOn(ctx.db.$client, 'prepare');
    try {
      for (const showAll of [false, true]) {
        const expected = (showAll ? rows : filtered).map(row => row.id);
        const pages = Math.ceil(expected.length / PAGE_SIZE);
        for (let i = 0; i < pages; ++i) {
          expect(idsOn(ctx, 'u1', i + 1, showAll)).toEqual(expected.slice(i * PAGE_SIZE, (i + 1) * PAGE_SIZE));
        }
        expect(idsOn(ctx, 'u1', 999, showAll)).toEqual(expected.slice((pages - 1) * PAGE_SIZE));
      }
      const reads = prepare.mock.calls.map(([query]) => query)
        .filter(query => query.includes('"purchase_message_id"') && query.includes('from "tx_log"'));
      expect(reads.length).toBeGreaterThan(0);
      for (const query of reads) expect(query).toMatch(/limit /i);
    } finally { prepare.mockRestore(); }
  });

  it('ignores another park’s reset and reversal links while clamping invalid pages', () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One'); getOrCreateUser(ctx, 'u2', 'Two');
    ctx.economy.apply('u1', { cash: 5 }, 'collect', 100);
    const first = ctx.db.select().from(schema.txLog).get()!;
    ctx.db.insert(schema.txLog).values({ userId: 'u2', reason: 'reverse', reversesId: first.id, createdAt: 100 }).run();
    adminReset(ctx, 'u2');
    expect(lineFor(ctx, 'u1', 1, first.id)).not.toMatch(/reversed|pre-reset/);
    const before = ctx.db.select().from(schema.txLog).all();
    const malformed = ledgerPayload(ctx, 'u2', 1, true).embeds[0].data.description;
    expect(malformed).toContain('inconsistent reversal link');
    expect(malformed).not.toContain(`reverses #${first.id}`);
    for (const action of [quoteReversal, adminReverse]) {
      expect(() => action(ctx, 'u1', first.id)).toThrow(/^Inconsistent reversal link\. Check the ledger before retrying\.$/);
    }
    expect(ctx.db.select().from(schema.txLog).all()).toEqual(before);
    expect(idsOn(ctx, 'u1', NaN)).toEqual([first.id]);
    expect(footerOf(ctx, 'u1', 1)).toBe('Page 1/1');
  });

  it('lists rows newest first with ids, and marks the three row states', () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: -300 }, 'build:paddock_plains', 100);
    const charge = ctx.db.select().from(schema.txLog).all().at(-1)!;
    ctx.economy.apply('u1', { cash: -50 }, 'decorate:fern', 200);
    const untouched = ctx.db.select().from(schema.txLog).all().at(-1)!;
    const { reversalId } = ctx.economy.reverse(charge.id, 300);

    expect(lineFor(ctx, 'u1', 1, reversalId)).toMatch(/reverses/i);        // the reversal row identifies its target
    expect(lineFor(ctx, 'u1', 1, charge.id)).toMatch(/already reversed/i); // and the charge is marked as made good
    expect(lineFor(ctx, 'u1', 1, charge.id)).toMatch(/does not remove or restore a lot/i); // side-effect note from Task 3
    // Discriminating: an implementation that stamped "already reversed" on every row would
    // pass every assertion above for free. The untouched charge's OWN line must not claim it.
    expect(lineFor(ctx, 'u1', 1, untouched.id)).not.toMatch(/already reversed/i);
  });

  it('suppresses the FALLBACK on a payout, but keeps it for an unrecognised charge', () => {
    // An income row must never read "unrecognised — check manually" merely because a future
    // feature shipped ahead of the table: that buries the note on the rows where it matters.
    // What is suppressed is only the fallback — a payout WITH an entry still prints it.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: 40 }, 'unknown-payout-reason', 100);
    const payout = ctx.db.select().from(schema.txLog).all().at(-1)!;
    // A genuine debit under a reason SIDE_EFFECTS has never heard of must still warn —
    // fail closed for money actually taken, never for money paid out.
    ctx.economy.apply('u1', { cash: -1 }, 'totally-unknown-reason', 200);
    const mystery = ctx.db.select().from(schema.txLog).all().at(-1)!;

    expect(lineFor(ctx, 'u1', 1, payout.id)).not.toMatch(/unrecognised/i);
    expect(lineFor(ctx, 'u1', 1, mystery.id)).toMatch(/unrecognised — check manually/i);
  });

  it('answers every live payout reason rather than rendering it blank', () => {
    // These rendered a BLANK note before: a blank and "this row left nothing behind" are
    // indistinguishable, and `trade` (whose counterparty row is still unreversed) and
    // `admin:give` (which can grant an egg and a dino under the same reason) are among the
    // rows an operator is most likely to reach for. Line-by-line, not a whole-blob match:
    // one reason answered would otherwise satisfy an assertion made for all of them.
    //
    // Several rows want MORE THAN ONE thing named, and each is asserted separately — a note
    // that mentions the claim but silently drops the item beside it is the failure mode here,
    // and one regex per row cannot see it. Every clause below was read off the call site's own
    // transaction rather than inferred from the reason's name: `collect` stamps the collection
    // anchor, `expedition-loot` inserts an egg, `admin:give` writes granted food as its own row.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    const cases: Array<[string, RegExp[]]> = [
      ['collect', [/collection window is already spent/i, /cannot collect that stretch of income again/i]],
      ['trade:7', [/changed hands/i, /own ledger row/i]],
      ['admin:give', [/egg or dino/i, /granted food is a separate ledger row/i]],
      ['milestone:200', [/milestone stays claimed/i]],
      ['expedition-loot:jungle', [/expedition stays claimed/i, /any egg or hatchling is unaffected/i, /food is a separate ledger row/i]],
      ['quest:daily', [/stays claimed/i]],
      ['season:rungs', [/season rungs/i]],
      ['battle:1-1', [/stars/i]],
    ];
    const ids = cases.map(([reason], n) => {
      ctx.economy.apply('u1', { cash: 1 }, reason, 100 + n);
      return ctx.db.select().from(schema.txLog).all().at(-1)!.id;
    });
    cases.forEach(([reason, wanted], n) => {
      const line = lineFor(ctx, 'u1', 1, ids[n]!);
      for (const w of wanted) expect(line, `${reason} ${w}`).toMatch(w);
      expect(line, reason).not.toMatch(/unrecognised/i);
    });
  });

  it('keeps a genuine entry on a payout — `sell` is the row that narrowed the rule', () => {
    // `sell` pays cash OUT and is in SIDE_EFFECTS: the only reason that is both. Gating the
    // whole note on "is this a charge" — the first version of this rule — made the most
    // consequential note in the table unreachable from either surface, while
    // tests/tx-reasons.test.ts went on asserting it directly and passing.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: 120, shards: 2 }, 'sell:triceratops', 100);
    const sold = ctx.db.select().from(schema.txLog).all().at(-1)!;
    expect(lineFor(ctx, 'u1', 1, sold.id)).toMatch(/does not bring it back/i);
    // Discriminating: it is the ENTRY that survives, not the suppression being reverted —
    // the same row must not also carry the fallback.
    expect(lineFor(ctx, 'u1', 1, sold.id)).not.toMatch(/unrecognised/i);
  });

  it('marks rows that predate a reset, using a real reset — not a hand-inserted row', () => {
    // adminReset UPDATEs the users row and never touches createdAt (that column means
    // account CREATION), so the boundary cannot be users.createdAt — it has to come from
    // the marker row adminReset itself writes into tx_log.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: -50 }, 'build:x', 100);   // before the reset
    const before = ctx.db.select().from(schema.txLog).all().at(-1)!;

    ctx.setNow(200);
    adminReset(ctx, 'u1');   // writes the boundary marker at createdAt=200
    const marker = ctx.db.select().from(schema.txLog).all().at(-1)!;

    ctx.economy.apply('u1', { cash: 20 }, 'collect', 300);    // after the reset
    const after = ctx.db.select().from(schema.txLog).all().at(-1)!;

    expect(lineFor(ctx, 'u1', 1, before.id)).toMatch(/pre-reset/i);
    expect(lineFor(ctx, 'u1', 1, after.id)).not.toMatch(/pre-reset/i);
    // The marker itself must never read like a chargeable row an operator might try to
    // reverse: no reason tag in the ordinary `reason` format, no "unrecognised" warning.
    const markerLine = lineFor(ctx, 'u1', 1, marker.id);
    expect(markerLine).toMatch(/account reset/i);
    expect(markerLine).not.toMatch(/unrecognised/i);
    expect(markerLine).not.toContain('`admin:reset`');
  });

  it('pages, and the page buttons carry the TARGET id', () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    for (let n = 0; n < PAGE_SIZE + 3; n++) ctx.economy.apply('u1', { cash: 1 }, 'collect', n);
    const p = ledgerPayload(ctx, 'u1', 1);
    expect(JSON.stringify(p.components)).toContain('admin:ledger:u1:2');
  });

  it('names the player rather than showing a bare snowflake, and names food rather than keying it', () => {
    // A raw id is not something an operator can check a refund against, and `ferns` is a code
    // identifier, not a word to put in front of a human.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.economy.apply('u1', { foods: { ferns: -2 } }, 'feed:trex', 100);
    const foodRow = ctx.db.select().from(schema.txLog).all().find((r) => r.foodId !== null)!;
    expect(ledgerPayload(ctx, 'u1', 1).embeds[0].data.title).toContain('Reg');
    expect(lineFor(ctx, 'u1', 1, foodRow.id)).toContain('-2 Ferns');
    expect(lineFor(ctx, 'u1', 1, foodRow.id)).not.toContain('ferns');
  });

  it('renders a row that moved nothing as such, never as a bare 0', () => {
    // Every feed and every cash-neutral trade writes a zero-delta base row alongside its real
    // one. Reversing it is inert AND permanently consumes that row's single reversal, so it
    // must never read like an amount an operator can hand back.
    //
    // Read through show-all, because the default view now hides exactly these rows — the
    // assertion is unchanged, only the view it is made against, since the wording still has to
    // be right on the surface that does print them. What hides them is pinned separately below.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { foods: { ferns: -2 } }, 'feed:trex', 100);
    const base = ctx.db.select().from(schema.txLog).all().find((r) => r.foodId === null)!;
    expect(base.cashDelta).toBe(0);
    expect(base.shardsDelta).toBe(0);
    expect(lineFor(ctx, 'u1', 1, base.id, true)).toMatch(/no movement/i);
  });

  it('cuts the reset boundary on the row id, so a charge in the same millisecond is still pre-reset', () => {
    // A millisecond holds more than one row, so a strict `createdAt <` comparison leaves a
    // charge stamped at the reset's own instant on the reversible side of a boundary it
    // actually predates. The marker is the FIRST insert in adminReset's transaction and
    // tx_log.id is AUTOINCREMENT, so the id is an exact cut with no tie possible.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.setNow(100);
    ctx.economy.apply('u1', { cash: -50 }, 'build:x', 100);
    const before = ctx.db.select().from(schema.txLog).all().at(-1)!;
    adminReset(ctx, 'u1');                       // marker stamped at the SAME instant, 100
    const marker = ctx.db.select().from(schema.txLog).all().at(-1)!;
    expect(marker.createdAt).toBe(before.createdAt);   // the tie a timestamp cannot break
    expect(lineFor(ctx, 'u1', 1, before.id)).toMatch(/pre-reset/i);
    // Both surfaces must agree, so the refusal is checked against the very same tie.
    expect(() => adminReverse(ctx, 'u1', before.id)).toThrow(/reset/i);
  });
});

// The zero-movement filter. On the live table 112 of 173 rows were feed base rows — zero-delta
// rows written alongside the food row that actually moved something — so page one of a real
// ledger was almost all 'no movement' and the charges an operator opens this view to find sat
// pages back. They are hidden by default and revealed by show-all.
describe('/admin ledger zero-movement filter', () => {
  // 12 feeds, each writing a zero-delta base row plus a food row: 24 rows, split exactly in
  // half, which is roughly the live table's own shape and puts BOTH views over PAGE_SIZE — so
  // the page count and the pager can each be read off one fixture.
  const FEEDS = 12;
  function seedFeeds(c: ReturnType<typeof makeCtx>) {
    getOrCreateUser(c, 'u1', 'One');
    c.db.update(schema.foodInventory).set({ qty: 1000 })
      .where(and(eq(schema.foodInventory.userId, 'u1'), eq(schema.foodInventory.foodId, 'ferns'))).run();
    for (let n = 0; n < FEEDS; n++) c.economy.apply('u1', { foods: { ferns: -2 } }, 'feed:trex', 100 + n);
  }
  const baseRows = (c: ReturnType<typeof makeCtx>) =>
    c.db.select().from(schema.txLog).all().filter((r) => r.foodId === null);

  it('hides rows that moved nothing by default, and keeps the ones beside them', () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { foods: { ferns: -2 } }, 'feed:trex', 100);
    const all = ctx.db.select().from(schema.txLog).all();
    const base = all.find((r) => r.foodId === null)!;
    const food = all.find((r) => r.foodId !== null)!;

    expect(idsOn(ctx, 'u1', 1)).toEqual([food.id]);
    // Discriminating in both directions: a filter that dropped the whole feed, or one that
    // dropped nothing, satisfies exactly one of these two.
    expect(idsOn(ctx, 'u1', 1)).not.toContain(base.id);
    // And the operator is told, in the singular — a filtered list that reads like a complete
    // one is how somebody concludes a charge does not exist.
    expect(footerOf(ctx, 'u1', 1)).toMatch(/1 row that moved nothing hidden/i);
  });

  it('lists them when show-all is set, and says so', () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { foods: { ferns: -2 } }, 'feed:trex', 100);
    const base = ctx.db.select().from(schema.txLog).all().find((r) => r.foodId === null)!;

    expect(idsOn(ctx, 'u1', 1, true)).toContain(base.id);
    // The other half of "a filtered view must not look like a complete one": an operator who
    // turns show-all on for an account that happens to have none would otherwise be left
    // checking whether the option took.
    expect(footerOf(ctx, 'u1', 1, true)).toMatch(/including those that moved nothing/i);
    expect(footerOf(ctx, 'u1', 1, true)).not.toMatch(/hidden/i);
  });

  it('says the rows are hidden rather than that there are none', () => {
    // A player whose every row moved nothing HAS a history, and 'No transactions.' denies it —
    // the same failure the footer note exists to prevent, in the one case where there is no
    // line left to hang it on.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: 0 }, 'trade:7', 100);
    expect(ledgerPayload(ctx, 'u1', 1).embeds[0].data.description).toBe('No rows moved anything.');
    expect(footerOf(ctx, 'u1', 1)).toMatch(/1 row that moved nothing hidden/i);
    // Discriminating: a player with genuinely no rows must still read as having none.
    getOrCreateUser(ctx, 'u2', 'Two');
    expect(ledgerPayload(ctx, 'u2', 1).embeds[0].data.description).toBe('No transactions.');
  });

  it('counts pages over the filtered set, not the full one', () => {
    const ctx = makeCtx();
    seedFeeds(ctx);
    expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(FEEDS * 2);
    // 12 rows filtered against 24 unfiltered, at PAGE_SIZE 10: two pages against three. A
    // paginate() still handed the full row set reads 1/3 here, and pages an operator through
    // a page that renders empty.
    expect(footerOf(ctx, 'u1', 1)).toContain(`Page 1/2`);
    expect(footerOf(ctx, 'u1', 1, true)).toContain(`Page 1/3`);
    expect(footerOf(ctx, 'u1', 1)).toMatch(new RegExp(`${FEEDS} rows that moved nothing hidden`, 'i'));
  });

  it('keeps the reset marker in view, though it moved nothing either', () => {
    // The marker is zero-delta by construction, so the movement test alone would hide it — and
    // it is the one row the operator cannot do without: every row below it is unreversible, and
    // adminReverse refuses them by that boundary whether this view drew it or not.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { foods: { ferns: -2 } }, 'feed:trex', 100);
    const feedBase = ctx.db.select().from(schema.txLog).all().find((r) => r.foodId === null)!;
    adminReset(ctx, 'u1');
    const marker = ctx.db.select().from(schema.txLog).all().at(-1)!;
    expect(marker.cashDelta).toBe(0);
    expect(marker.shardsDelta).toBe(0);

    expect(idsOn(ctx, 'u1', 1)).toContain(marker.id);
    expect(idsOn(ctx, 'u1', 1, true)).toContain(marker.id);
    expect(lineFor(ctx, 'u1', 1, marker.id)).toMatch(/account reset/i);
    // Discriminating: the filter really is running in this fixture — the OTHER zero-delta row
    // is gone, so the marker survives a live filter rather than an inert one.
    expect(idsOn(ctx, 'u1', 1)).not.toContain(feedBase.id);
  });

  it('still marks a charge as reversed when the reversal row is filtered out of view', () => {
    // The already-reversed map is derived over the player's WHOLE row set, never the rendered
    // one. Narrow it to what is on screen and a charge whose compensating row is hidden reads
    // as un-reversed — and the operator's next move on a charge that reads that way is to
    // reverse it, which EconomyService refuses, but only after they have decided the player is
    // owed money.
    //
    // The zero-delta reversal row is INSERTED rather than produced: EconomyService.reverse
    // negates its target's deltas, so a moving charge always gets a moving reversal and this
    // exact pairing is not reachable through it today. What is pinned here is the derivation's
    // DOMAIN — the sibling case below is the reachable one, and both break under the same edit.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: -300 }, 'build:paddock_plains', 100);
    const charge = ctx.db.select().from(schema.txLog).all().at(-1)!;
    ctx.db.insert(schema.txLog).values({
      userId: 'u1', cashDelta: 0, shardsDelta: 0, reason: 'reverse',
      createdAt: 200, reversesId: charge.id,
    }).run();
    const reversal = ctx.db.select().from(schema.txLog).all().at(-1)!;

    expect(idsOn(ctx, 'u1', 1)).not.toContain(reversal.id);   // the reversal really is hidden
    expect(idsOn(ctx, 'u1', 1)).toContain(charge.id);         // and the charge really is not
    expect(lineFor(ctx, 'u1', 1, charge.id)).toMatch(/already reversed by #/i);
    // Discriminating: it names the row that did it, so a mark stamped on every charge for free
    // would not satisfy this.
    expect(lineFor(ctx, 'u1', 1, charge.id)).toContain(`already reversed by #${reversal.id}`);
  });

  it('still marks a charge as reversed when the reversal row sits on another page', () => {
    // The reachable sibling of the case above, and the same invariant: neither the filter nor
    // the page may narrow what the map is built from.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: -300 }, 'build:paddock_plains', 100);
    const charge = ctx.db.select().from(schema.txLog).all().at(-1)!;
    const { reversalId } = ctx.economy.reverse(charge.id, 200);
    // Exactly PAGE_SIZE - 1 more rows, so the total is PAGE_SIZE + 1 and the split falls
    // BETWEEN the pair: the reversal is the last row on page 1 and the charge is alone on
    // page 2. One row either side of that and the two land on the same page, which is what
    // this test was doing before a mutation run caught it passing for free.
    for (let n = 0; n < PAGE_SIZE - 1; n++) ctx.economy.apply('u1', { cash: 1 }, 'collect', 300 + n);

    expect(idsOn(ctx, 'u1', 1)).toContain(reversalId);      // the reversal is on page 1
    expect(idsOn(ctx, 'u1', 1)).not.toContain(charge.id);   // and the charge has fallen off it
    expect(idsOn(ctx, 'u1', 2)).toEqual([charge.id]);
    expect(lineFor(ctx, 'u1', 2, charge.id)).toContain(`already reversed by #${reversalId}`);
  });

  // The /dex list defect, applied to this list: `pageRow`'s customId is
  // `<prefix>:<action>:<userId>:<page>` and has nowhere to put filter state, so paging a
  // FILTERED list through it silently returns the UNFILTERED page — wrong rows, wrong count,
  // no error anywhere. The flag therefore rides in the ledger's own page-button id and is
  // parsed back out, and these are the tests that hold it there.
  describe('the pager carries the show-all flag across a page change', () => {
    function nextId(c: ReturnType<typeof makeCtx>, showAll: boolean): string {
      const json = ledgerPayload(c, 'u1', 1, showAll).components[0]!.toJSON() as
        { components: Array<{ custom_id: string; label: string }> };
      return json.components.find((c2) => c2.label === 'Next ▶')!.custom_id;
    }
    const rendered = (r: unknown) =>
      (JSON.parse(JSON.stringify(r)) as { embeds: Array<{ description: string; footer: { text: string } }> }).embeds[0]!;

    it('mints the flag into the button id, both ways round', () => {
      const ctx = makeCtx();
      seedFeeds(ctx);
      // Pinned literally: the shape is the contract the handler parses, and a slug that
      // silently changed spelling would degrade to the default at the far end with nothing
      // failing. 39 characters at a 19-digit snowflake, well inside Discord's 100.
      expect(nextId(ctx, false)).toBe('admin:ledger:u1:2:-');
      expect(nextId(ctx, true)).toBe('admin:ledger:u1:2:all');
    });

    it('routes a show-all Next to the show-all page 2, and hands the flag on again', async () => {
      const ctx = makeCtx();
      seedFeeds(ctx);
      const customId = nextId(ctx, true);
      const b = fakeButton({ customId, user: 'owner', componentIds: [customId] });
      await routeInteraction(ctx, testRegistry, b.asInteraction());

      expect(b.replies).toHaveLength(1);
      const e = rendered(b.replies[0]);
      // 2/3, not 2/2: the page count itself gives the dropped flag away, because the filtered
      // list is a page shorter. This is the assertion the /dex defect would have failed.
      expect(e.footer.text).toContain('Page 2/3');
      expect(e.footer.text).toMatch(/including those that moved nothing/i);
      // And the rows really are the unfiltered ones — at least one zero-movement row is listed.
      expect(baseRows(ctx).some((r) => e.description.includes(`\`#${r.id}\``))).toBe(true);
      // The flag has to survive every hop, not just the first: page 2's own buttons carry it.
      expect(JSON.stringify(b.replies[0])).toContain('admin:ledger:u1:3:all');
    });

    it('routes a default Next to the filtered page 2, still filtered', async () => {
      const ctx = makeCtx();
      seedFeeds(ctx);
      const customId = nextId(ctx, false);
      const b = fakeButton({ customId, user: 'owner', componentIds: [customId] });
      await routeInteraction(ctx, testRegistry, b.asInteraction());

      const e = rendered(b.replies[0]);
      expect(e.footer.text).toContain('Page 2/2');
      expect(e.footer.text).toMatch(/rows that moved nothing hidden/i);
      // The mirror of the assertion above: NO zero-movement row survives onto this page.
      expect(baseRows(ctx).some((r) => e.description.includes(`\`#${r.id}\``))).toBe(false);
    });

    it('degrades an unrecognised flag slug to the default rather than erroring', async () => {
      // Everything after the prefix is client-supplied. An id from an older deploy, or a
      // forged one, must land on the hidden default — the direction where the footer then says
      // rows are missing — never on an error and never on a silently widened view.
      const ctx = makeCtx();
      seedFeeds(ctx);
      const customId = 'admin:ledger:u1:2:yes';
      const b = fakeButton({ customId, user: 'owner', componentIds: [customId] });
      await routeInteraction(ctx, testRegistry, b.asInteraction());

      expect(b.replies).toHaveLength(1);
      expect(rendered(b.replies[0]).footer.text).toContain('Page 2/2');
      expect(rendered(b.replies[0]).footer.text).toMatch(/hidden/i);
    });
  });

  it('lets /admin reverse take a hidden row’s id — hiding is display, not permission', () => {
    // The filter must never become a guard by accident. A zero-movement row is pointless to
    // reverse, not forbidden, and an operator who typed its id would otherwise get a refusal
    // for a reason no message anywhere explains.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { foods: { ferns: -2 } }, 'feed:trex', 100);
    const base = ctx.db.select().from(schema.txLog).all().find((r) => r.foodId === null)!;
    expect(idsOn(ctx, 'u1', 1)).not.toContain(base.id);   // it is not on screen
    const out = adminReverse(ctx, 'u1', base.id);          // and it is still reversible
    expect(out.txId).toBe(base.id);
    expect(out.moved).toMatch(/no movement/i);
  });
});

// Every test above reaches ledgerPayload directly or through the pager, so the COMMAND branch
// — the one an operator actually types — had no coverage at all, its ephemeral flag included.
// That flag is the whole reason /admin ledger is safe to run in a live channel: without it a
// player's complete financial history posts publicly, and the entire suite stayed green.
describe('/admin ledger command', () => {
  it('redacts rejected controls when a ledger page is stale', async () => {
    const ctx = makeCtx();
    const stale = fakeButton({ customId: 'admin:ledger:private-target:2:-', user: 'owner', componentIds: [] });
    const warn = vi.spyOn(logger, 'warn');
    try {
      await routeInteraction(ctx, testRegistry, stale.asInteraction());
      expect(warn.mock.calls).toEqual([[{ operation: 'admin.ledger', stage: 'stale-control' }, 'component id not present on its message']]);
      expect(stale.deferOpts).toEqual([{ kind: 'update' }]);
    } finally { warn.mockRestore(); }
  });

  it('keeps failed private replies and page edits out of the logs', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'private-target', 'private-name');
    const cmd = fakeCommand({ name: 'admin', sub: 'ledger', user: 'owner', options: { user: 'private-target' } });
    const id = 'admin:ledger:private-target:1:-';
    const page = fakeButton({ customId: id, user: 'owner', componentIds: [id] });
    const failure = { requestBody: 'private-receipt', url: 'private-callback', status: 403, code: 50013 };
    const errors = vi.spyOn(logger, 'error');
    try {
      vi.spyOn(cmd.asChatInput(), 'reply').mockRejectedValueOnce(failure);
      Object.assign(page.asInteraction(), { update: vi.fn().mockRejectedValueOnce(failure) });
      await routeInteraction(ctx, testRegistry, cmd.asInteraction());
      await routeInteraction(ctx, testRegistry, page.asInteraction());
      expect(errors).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(errors.mock.calls)).not.toContain('private-');
      for (const i of [cmd, page]) expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    } finally { errors.mockRestore(); }
  });

  it('answers ephemerally with the player’s rows', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: -300 }, 'build:paddock_plains', 100);
    const charge = ctx.db.select().from(schema.txLog).all().at(-1)!;
    const i = fakeCommand({ name: 'admin', sub: 'ledger', user: 'owner', options: { user: 'u1' } });
    await adminModule.commands[0].execute(ctx, i.asChatInput());
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    // And it is the real ledger, not an empty shell that would satisfy the flag check alone.
    expect(JSON.stringify(i.replies[0])).toContain(`#${charge.id}`);
    expect(JSON.stringify(i.replies[0])).toContain('does not remove or restore a lot');
  });

  it('honours the page option', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    for (let n = 0; n < PAGE_SIZE + 3; n++) ctx.economy.apply('u1', { cash: 1 }, 'collect', n);
    const i = fakeCommand({ name: 'admin', sub: 'ledger', user: 'owner',
      options: { user: 'u1', page: 2 } });
    await adminModule.commands[0].execute(ctx, i.asChatInput());
    expect(JSON.stringify(i.replies[0])).toContain('Page 2/2');
  });

  it('wires the show-all option through to the view', async () => {
    // The option and the parameter are two different things, and a handler that read the
    // option and then never passed it — or never read it at all — leaves every ledgerPayload
    // test above green while the operator's only way to see a hidden row does nothing.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { foods: { ferns: -2 } }, 'feed:trex', 100);
    const base = ctx.db.select().from(schema.txLog).all().find((r) => r.foodId === null)!;

    const off = fakeCommand({ name: 'admin', sub: 'ledger', user: 'owner', options: { user: 'u1' } });
    await adminModule.commands[0].execute(ctx, off.asChatInput());
    // Backtick-delimited, so `#5` cannot be satisfied by a `#15` elsewhere in the payload.
    expect(JSON.stringify(off.replies[0])).not.toContain(`\`#${base.id}\``);

    const on = fakeCommand({ name: 'admin', sub: 'ledger', user: 'owner',
      options: { user: 'u1', 'show-all': true } });
    await adminModule.commands[0].execute(ctx, on.asChatInput());
    expect(JSON.stringify(on.replies[0])).toContain(`\`#${base.id}\``);
    // Still ephemeral — the option must not have taken the reply off that path.
    expect((on.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });

  it('is refused for a non-owner and leaks no rows', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: -300 }, 'build:paddock_plains', 100);
    const i = fakeCommand({ name: 'admin', sub: 'ledger', user: 'u2', options: { user: 'u1' } });
    await adminModule.commands[0].execute(ctx, i.asChatInput());
    // The refusal itself, not merely the absence of a leak: a handler that silently did
    // nothing would satisfy the second assertion on its own.
    expect(replyText(i.replies[0])).toMatch(/owner only/i);
    expect(JSON.stringify(i.replies)).not.toContain('does not remove or restore a lot');
  });
});

// The brief's own three tests above only call ledgerPayload directly — never the component
// handler, never routeInteraction. Dispatching through the real ModuleRegistry (testRegistry)
// is what catches a wiring mistake findComponent's PREFIX match can make: it compares only
// customId.split(':')[0], so a component registered with prefix 'admin:ledger' (three
// segments long) would never match an 'admin:ledger:<uid>:<page>' click at all and the pager
// would be a dead button in production while every offline test above still passed.
describe('/admin ledger component', () => {
  function build() {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    for (let n = 0; n < PAGE_SIZE + 3; n++) ctx.economy.apply('u1', { cash: 1 }, 'collect', n);
    return ctx;
  }
  function nextButtonId(ctx: ReturnType<typeof makeCtx>): string {
    const p = ledgerPayload(ctx, 'u1', 1);
    const json = p.components[0]!.toJSON() as { components: Array<{ custom_id: string; label: string }> };
    return json.components.find((c) => c.label === 'Next ▶')!.custom_id;
  }

  it('routes the real Next button through the registry and pages the ledger', async () => {
    const ctx = build();
    const customId = nextButtonId(ctx);
    const b = fakeButton({ customId, user: 'owner', componentIds: [customId] });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.deferOpts).toHaveLength(0);   // dispatched, not rejected by the router guard
    expect(b.replies).toHaveLength(1);     // i.update() ran — the handler, not the no-op arm
    expect(JSON.stringify(b.replies[0])).toContain('Page 2/2');
  });

  it('the target clicking their own audit log is rejected — the gate is ownerId, never the customId segment', async () => {
    const ctx = build();
    const customId = nextButtonId(ctx);   // customId's own segment names u1, the target
    const b = fakeButton({ customId, user: 'u1', componentIds: [customId] });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replies).toHaveLength(0);          // no i.update() — the target never sees page 2
    expect(b.deferOpts).toHaveLength(1);
    expect(b.deferOpts[0]).toMatchObject({ kind: 'update' });
  });
});

describe('/admin reverse', () => {
  const seed = (c: ReturnType<typeof makeCtx>) => {
    getOrCreateUser(c, 'u1', 'One');                                     // 500 cash
    c.economy.apply('u1', { cash: -300 }, 'build:paddock_plains', 100);  // -> 200
    return c.db.select().from(schema.txLog).all().at(-1)!;
  };
  const cashOf = (c: ReturnType<typeof makeCtx>, id: string) =>
    c.db.select().from(schema.users).where(eq(schema.users.discordId, id)).get()!.cash;
  const reversalOf = (c: ReturnType<typeof makeCtx>, id: number) =>
    c.db.select().from(schema.txLog).all().find((r) => r.reversesId === id);

  function action(i: ReturnType<typeof fakeCommand>, index = 0) {
    const card = i.replies[0] as { flags: number; components: Array<{ toJSON(): { components: { custom_id: string }[] } }> };
    expect(card.flags).toBe(MessageFlags.Ephemeral);
    return card.components[0].toJSON().components[index].custom_id;
  }

  async function confirm(ctx: ReturnType<typeof makeCtx>, i: ReturnType<typeof fakeCommand>) {
    const click = fakeButton({ user: 'owner', customId: action(i), ephemeral: true });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    expect(click.replyKinds).toEqual(['editReply']);
    expect(click.replies[0]).toMatchObject({ components: [] });
    return replyText(click.replies[0]);
  }

  async function preview(ctx: ReturnType<typeof makeCtx>, tx: number, note?: string) {
    const i = fakeCommand({ name: 'admin', sub: 'reverse', user: 'owner',
      options: { user: 'u1', tx, ...(note ? { note } : {}) } });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    return i;
  }

  it('previews an already hatched egg without claiming the original egg still exists', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    const egg = buyEgg(ctx, 'u1', 'common');
    const charge = ctx.db.select().from(schema.txLog).all().find(r => r.reason === 'shop-egg:common')!;
    incubateEgg(ctx, 'u1', egg.id, null);
    ctx.setNow(4 * 3_600_000);
    const { dinoId } = hatchEgg(ctx, 'u1', egg.id);
    const i = await preview(ctx, charge.id);
    expect(replyText(i.replies[0])).toContain('does not reclaim the egg or its hatchling');
    expect(await confirm(ctx, i)).toContain('+500 cash');
    expect(ctx.db.select().from(schema.eggs).where(eq(schema.eggs.id, egg.id)).get()).toBeUndefined();
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, dinoId)).get()?.userId).toBe('u1');
  });

  it('refunds one egg charge without pulling an egg back from another park', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    getOrCreateUser(ctx, 'u2', 'Two');
    const egg = buyEgg(ctx, 'u1', 'common');
    const charge = ctx.db.select().from(schema.txLog).all().find(r => r.reason === 'shop-egg:common')!;
    const i = await preview(ctx, charge.id);
    expect(replyText(i.replies[0])).toContain('+500 cash');
    expect(replyText(i.replies[0])).toContain('egg');
    expect(cashOf(ctx, 'u1')).toBe(0);
    ctx.db.update(schema.eggs).set({ userId: 'u2' }).where(eq(schema.eggs.id, egg.id)).run();
    expect(await confirm(ctx, i)).toContain('+500 cash');
    expect(ctx.db.select().from(schema.eggs).where(eq(schema.eggs.id, egg.id)).get()?.userId).toBe('u2');
    expect(cashOf(ctx, 'u1')).toBe(500);
  });

  it('distinguishes a food clawback from its separate purchase charge and previews a batch refund', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: -10, foods: { ferns: 2 } }, 'shop-food:ferns:2', 10);
    const food = ctx.db.select().from(schema.txLog).all().find(r => r.foodDelta === 2)!;
    const i = await preview(ctx, food.id);
    expect(replyText(i.replies[0])).toContain('-2 Ferns');
    expect(replyText(i.replies[0])).toContain('cash charge');
    expect(await confirm(ctx, i)).toContain('-2 Ferns');
    expect(cashOf(ctx, 'u1')).toBe(490);
    const batch = ctx.economy.chargeFeedBatch('u1', { foods: { ferns: 5 }, housed: 1, stored: 0 }, 11);
    const refund = await preview(ctx, batch);
    expect(replyText(refund.replies[0])).toContain('+5 Ferns');
    expect(replyText(refund.replies[0])).toContain('stay fed');
    expect(await confirm(ctx, refund)).toContain('+5 Ferns');
    expect(ctx.economy.getFoodInventory('u1').ferns).toBe(10);
  });

  it('requires acknowledgement first and preserves the private receipt when editing fails', async () => {
    const ctx = makeCtx();
    const row = seed(ctx);
    const i = await preview(ctx, row.id, 'private note');
    const click = () => fakeButton({ user: 'owner', customId: action(i), ephemeral: true });
    const denied = click();
    Object.assign(denied.asInteraction(), { deferUpdate: async () => { throw new Error('private error'); } });
    await routeInteraction(ctx, testRegistry, denied.asInteraction());
    expect(reversalOf(ctx, row.id)).toBeUndefined();
    expect(ctx.notifications).toHaveLength(0);
    const retry = click();
    Object.assign(retry.asInteraction(), { editReply: async () => { throw new Error('private error'); } });
    await routeInteraction(ctx, testRegistry, retry.asInteraction());
    expect(retry.replyKinds).toEqual(['followUp']);
    expect(retry.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(replyText(retry.replies[0])).toContain('+300 cash');
    expect(ctx.notifications).toHaveLength(1);
  });

  it('does not claim a replaced paddock exists or undo its replacement', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.db.update(schema.users).set({ cash: 50_000, ratingHighWater: 950 }).run();
    const original = buildLot(ctx, 'u1', 'carnivore_paddock');
    const charge = ctx.db.select().from(schema.txLog).all().find(r => r.reason === 'build:carnivore_paddock')!;
    for (let n = 0; n < 9; n++) {
      ctx.db.insert(schema.lots).values({ userId: 'u1', kind: 'herbivore_paddock', type: 'paddock', name: 'Pen' }).run();
    }
    const quote = replacementQuote(ctx, 'u1', 'gene_lab', original.id);
    const lab = buildLot(ctx, 'u1', 'gene_lab', { replacement: { lotId: original.id, key: quote.key } });
    const i = await preview(ctx, charge.id);
    expect(replyText(i.replies[0])).toContain('does not remove or restore a lot');
    expect(await confirm(ctx, i)).toContain('does not remove or restore a lot');
    expect(ctx.db.select().from(schema.lots).where(eq(schema.lots.id, original.id)).get()).toBeUndefined();
    expect(ctx.db.select().from(schema.lots).where(eq(schema.lots.id, lab.id)).get()?.kind).toBe('gene_lab');
  });

  it('previews both sale deductions without promising to restore the dinosaur', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    const sale = ctx.economy.apply('u1', { cash: 120, shards: 2 }, 'sell:triceratops', 100);
    const i = await preview(ctx, sale);
    expect(replyText(i.replies[0])).toContain('-120 cash -2 shards');
    expect(replyText(i.replies[0])).toContain('Reversing the payout does not bring it back');
    expect(await confirm(ctx, i)).toContain('-120 cash -2 shards');
  });

  it.each([false, true])('points to the full ledger after failed receipts (zero movement %s)', async zero => {
    const ctx = makeCtx();
    const row = seed(ctx);
    if (zero) ctx.db.update(schema.txLog).set({ cashDelta: 0 }).where(eq(schema.txLog.id, row.id)).run();
    const i = await preview(ctx, row.id, 'private note');
    const click = fakeButton({ user: 'owner', customId: action(i), ephemeral: true });
    const failure = async () => { throw new Error('private error'); };
    const interaction = click.asInteraction();
    if (!interaction.isButton()) throw new Error('Expected a button');
    const follow = interaction.followUp.bind(interaction);
    Object.assign(interaction, { editReply: failure, followUp: vi.fn(follow).mockRejectedValueOnce(new Error('private error')) });
    await routeInteraction(ctx, testRegistry, interaction);
    expect(replyText(click.replies[0])).toMatch(/original.*transaction.*admin ledger.*show-all: true/i);
    expect(click.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(cashOf(ctx, 'u1')).toBe(zero ? 200 : 500);
    const reversal = reversalOf(ctx, row.id)!;
    expect(lineFor(ctx, 'u1', 1, row.id, true)).toContain(`already reversed by #${reversal.id}`);
    expect(ctx.notifications).toHaveLength(1);
    expect(reversalOf(ctx, row.id)).toBeDefined();
  });

  it('keeps note delivery failures out of the log payload after commit', async () => {
    const ctx = makeCtx();
    const row = seed(ctx);
    const warn = vi.spyOn(logger, 'warn');
    try {
      ctx.notify = async () => { throw { requestBody: 'private note', status: 403, code: 50007 }; };
      const i = await preview(ctx, row.id, 'private note');
      expect(await confirm(ctx, i)).toContain('Note queued');
      expect(cashOf(ctx, 'u1')).toBe(500);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        { operation: 'admin.reverse', status: 403, code: 50007 }, 'reversal note could not be delivered');
    } finally { warn.mockRestore(); }
  });

  it('privately previews the exact effect and consumes no funds or note on cancellation', async () => {
    const ctx = makeCtx();
    const row = seed(ctx);
    const i = await preview(ctx, row.id, 'private note');
    expect(replyText(i.replies[0])).toContain(`#${row.id} for <@u1>`);
    expect(replyText(i.replies[0])).toContain('+300 cash');
    expect(replyText(i.replies[0])).toContain('does not remove or restore a lot');
    expect(action(i)).not.toContain('private note');
    expect(cashOf(ctx, 'u1')).toBe(200);
    expect(reversalOf(ctx, row.id)).toBeUndefined();
    const cancel = fakeButton({ user: 'owner', customId: action(i, 1), ephemeral: true });
    await routeInteraction(ctx, testRegistry, cancel.asInteraction());
    expect(replyText(cancel.replies[0])).toMatch(/cancelled/i);
    const late = fakeButton({ user: 'owner', customId: action(i), ephemeral: true });
    await routeInteraction(ctx, testRegistry, late.asInteraction());
    expect(late.replyKinds).toEqual(['followUp']);
    expect(cashOf(ctx, 'u1')).toBe(200);
    expect(ctx.notifications).toHaveLength(0);
    expect(reversalOf(ctx, row.id)).toBeUndefined();
  });

  it('rejects a public or unoffered button, a non-owner and a replaced preview before posting once', async () => {
    const ctx = makeCtx();
    const row = seed(ctx);
    const old = await preview(ctx, row.id);
    const i = await preview(ctx, row.id, 'private note');
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    for (const patch of [{ user: 'stranger' }, { ephemeral: false }, { componentIds: [] },
      { customId: 'admin:reverse', componentIds: [] }, { customId: action(old) }, { customId: action(i) + ':extra' }]) {
      const click = fakeButton({ user: 'owner', customId: action(i), ephemeral: true, ...patch });
      await routeInteraction(ctx, testRegistry, click.asInteraction(), hooks);
    }
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
    expect(cashOf(ctx, 'u1')).toBe(200);
    expect(ctx.notifications).toHaveLength(0);
    const clicks = [1, 2].map(() => fakeButton({ user: 'owner', customId: action(i), ephemeral: true }));
    await Promise.all(clicks.map(click => routeInteraction(ctx, testRegistry, click.asInteraction(), hooks)));
    expect(clicks.flatMap(click => click.replyKinds).sort()).toEqual(['editReply', 'followUp']);
    expect(cashOf(ctx, 'u1')).toBe(500);
    expect(ctx.notifications).toHaveLength(1);
    expect(hooks.postDispatch).not.toHaveBeenCalled();
    expect(replyText((await preview(ctx, row.id)).replies[0])).toMatch(/already reversed/);
  });

  it('refuses an expired or materially changed debit, then checks the reset boundary again', async () => {
    const ctx = makeCtx();
    const row = seed(ctx);
    const i = await preview(ctx, row.id);
    ctx.setNow(300_000);
    expect(await confirm(ctx, i)).toMatch(/expired/i);
    const stale = await preview(ctx, row.id);
    ctx.db.update(schema.txLog).set({ cashDelta: -301 }).where(eq(schema.txLog.id, row.id)).run();
    expect(await confirm(ctx, stale)).toMatch(/changed/i);
    expect(cashOf(ctx, 'u1')).toBe(200);
    const beforeReset = await preview(ctx, row.id);
    adminReset(ctx, 'u1');
    expect(await confirm(ctx, beforeReset)).toMatch(/reset/i);
    expect(reversalOf(ctx, row.id)).toBeUndefined();
  });

  it('rechecks available funds for a clawback and sends no note on refusal', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    const tx = ctx.economy.apply('u1', { cash: 40 }, 'collect', 0);
    const i = await preview(ctx, tx, 'private note');
    expect(replyText(i.replies[0])).toContain('-40 cash');
    ctx.economy.apply('u1', { cash: -540 }, 'build:paddock_plains', 1);
    expect(await confirm(ctx, i)).toMatch(/short/i);
    expect(reversalOf(ctx, tx)).toBeUndefined();
    expect(ctx.notifications).toHaveLength(0);
  });

  it('reverses and reports what the money did not undo', () => {
    const ctx = makeCtx();
    const charge = seed(ctx);
    const out = adminReverse(ctx, 'u1', charge.id);
    expect(out.sideEffect).toMatch(/does not remove or restore a lot/i);
    expect(out.notified).toBe(false);
    expect(cashOf(ctx, 'u1')).toBe(500);
    // The money came back as a compensating row pointing at the charge, never an edit of it.
    expect(reversalOf(ctx, charge.id)!.cashDelta).toBe(300);
  });

  it('refuses an unknown transaction id', () => {
    const ctx = makeCtx();
    seed(ctx);
    expect(() => adminReverse(ctx, 'u1', 9999)).toThrow(AdminError);
    expect(() => adminReverse(ctx, 'u1', 9999)).toThrow(/no transaction/i);
  });

  it('refuses a row belonging to another player', () => {
    // The user option is redundant on purpose: it is the confirmation step that turns a
    // mistyped id into a refusal rather than a refund to the wrong person.
    const ctx = makeCtx();
    const charge = seed(ctx);
    getOrCreateUser(ctx, 'u2', 'Two');
    expect(() => adminReverse(ctx, 'u2', charge.id, 'sorry about that')).toThrow(AdminError);
    expect(() => adminReverse(ctx, 'u2', charge.id, 'sorry about that')).toThrow(/different player/i);
    // Discriminating: neither the named player nor the row's real owner was paid.
    expect(cashOf(ctx, 'u2')).toBe(500);
    expect(cashOf(ctx, 'u1')).toBe(200);
    // ORDERING, checked with a note in hand: a refusal must never tell a player money moved.
    // This one catches a notify hoisted above the guards; the overdraw test below catches the
    // narrower hoist, above the reversal but below them.
    expect(ctx.notifications).toHaveLength(0);
  });

  it('refuses a charge that predates a reset, using a real reset — not a hand-inserted row', () => {
    // adminReset UPDATEs the users row and never touches createdAt (that column means account
    // CREATION), so the boundary cannot come from users.createdAt — it is the marker row the
    // reset itself writes into the ledger.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: -50 }, 'build:x', 100);
    const before = ctx.db.select().from(schema.txLog).all().at(-1)!;
    ctx.setNow(200);
    adminReset(ctx, 'u1');                                   // writes the marker at 200
    ctx.economy.apply('u1', { cash: -20 }, 'build:y', 300);
    const after = ctx.db.select().from(schema.txLog).all().at(-1)!;

    expect(() => adminReverse(ctx, 'u1', before.id)).toThrow(/reset/i);
    expect(reversalOf(ctx, before.id)).toBeUndefined();
    // Discriminating: it is the boundary that refuses, not the reversal path being broken —
    // the same shape of charge on the other side of the marker reverses cleanly.
    expect(() => adminReverse(ctx, 'u1', after.id)).not.toThrow();
    expect(cashOf(ctx, 'u1')).toBe(500);
  });

  it('refuses the reset marker row itself', () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.setNow(200);
    adminReset(ctx, 'u1');
    const marker = ctx.db.select().from(schema.txLog).all().at(-1)!;
    expect(() => adminReverse(ctx, 'u1', marker.id)).toThrow(AdminError);
    // Reversing a zero-delta row is economically inert, so a balance assertion would prove
    // nothing. What must not happen is a nonsense "reverses #<marker>" row landing in the
    // very ledger this feature exists to make readable.
    expect(reversalOf(ctx, marker.id)).toBeUndefined();
  });

  it('refuses a reversal that would overdraw the player, and names the shortfall', () => {
    // Reversal is symmetric on purpose: reversing a credit takes the cash back. A player who
    // already spent it cannot pay, and "insufficient cash" alone does not tell the operator
    // whether they are 5 short or 5,000,000 short.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');                             // 500
    ctx.economy.apply('u1', { cash: 1000 }, 'admin:give', 100);    // -> 1500
    const credit = ctx.db.select().from(schema.txLog).all().at(-1)!;
    ctx.economy.apply('u1', { cash: -1400 }, 'build:x', 200);      // -> 100
    expect(() => adminReverse(ctx, 'u1', credit.id, 'clawing back a mis-grant')).toThrow(AdminError);
    expect(() => adminReverse(ctx, 'u1', credit.id, 'clawing back a mis-grant')).toThrow(/900 short/);
    // The rollback is the guard, not a pre-check: nothing moved and nothing was recorded.
    expect(cashOf(ctx, 'u1')).toBe(100);
    expect(reversalOf(ctx, credit.id)).toBeUndefined();
    // ORDERING — the assertion that pins "notify AFTER the commit, never before". This refusal
    // comes from inside the economy transaction, i.e. BELOW every guard, so a notify block
    // hoisted above the reverse call would queue a note here even though the money never
    // moved. It is the only case in this suite that can see that hoist.
    expect(ctx.notifications).toHaveLength(0);
  });

  it('surfaces the ledger primitive’s own refusals as operator errors', () => {
    const ctx = makeCtx();
    const charge = seed(ctx);
    adminReverse(ctx, 'u1', charge.id);
    const reversal = reversalOf(ctx, charge.id)!;
    expect(() => adminReverse(ctx, 'u1', charge.id)).toThrow(AdminError);
    expect(() => adminReverse(ctx, 'u1', charge.id)).toThrow(/already reversed/i);
    expect(() => adminReverse(ctx, 'u1', reversal.id)).toThrow(AdminError);
    expect(() => adminReverse(ctx, 'u1', reversal.id)).toThrow(/terminal/i);
  });

  it('leaves the side-effect note empty for a payout, but keeps it for an unrecognised charge', () => {
    // The ledger view drops the FALLBACK on a payout under a reason SIDE_EFFECTS has never
    // heard of, so that a future income path cannot fill the column with
    // "unrecognised — check manually" and train the operator to skip it. Both halves of this
    // feature answer for the same row, so the reversal reply has to agree — and reversing a
    // CREDIT, the symmetric case, is exactly where they disagreed.
    //
    // The subject used to be `collect`, which now carries an entry of its own — the whole
    // point of the table covering every emitted reason is that the suppression is a backstop
    // for reasons nobody has taught it yet, so that is what this now exercises.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: 40 }, 'unknown-payout-reason', 100);
    const payout = ctx.db.select().from(schema.txLog).all().at(-1)!;
    expect(adminReverse(ctx, 'u1', payout.id).sideEffect).toBe('');
    expect(cashOf(ctx, 'u1')).toBe(500);
    // Discriminating: this is not a blanket suppression. A genuine debit under a reason
    // nothing recognises must still warn — fail CLOSED for money actually taken.
    ctx.economy.apply('u1', { cash: -5 }, 'totally-unknown-reason', 200);
    const mystery = ctx.db.select().from(schema.txLog).all().at(-1)!;
    expect(adminReverse(ctx, 'u1', mystery.id).sideEffect).toMatch(/unrecognised/i);
    // And a live payout reason is answered rather than left blank: `collect` is the row an
    // active park generates over and over, and a blank there is indistinguishable from
    // "this row left nothing behind".
    ctx.economy.apply('u1', { cash: 7 }, 'collect', 300);
    const collected = ctx.db.select().from(schema.txLog).all().at(-1)!;
    expect(adminReverse(ctx, 'u1', collected.id).sideEffect).not.toBe('');
  });

  it('names the entry when the reversed row is a payout that HAS one', () => {
    // The other half of the narrowed rule, on the surface that reads it aloud: reversing a
    // sale takes back the cash and cannot bring the dino back, which is the single most
    // consequential thing an operator can be told at this moment. Suppressing it because the
    // row happened to be a credit is the defect this pins shut.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: 120, shards: 2 }, 'sell:triceratops', 100);
    const sold = ctx.db.select().from(schema.txLog).all().at(-1)!;
    expect(adminReverse(ctx, 'u1', sold.id).sideEffect).toMatch(/does not bring it back/i);
    // Discriminating: the reversal really did run symmetric — the sale's cash and shards
    // both came back out — so this is the live path, not a formatting helper called in
    // isolation.
    expect(cashOf(ctx, 'u1')).toBe(500);
    const u = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!;
    expect(u.shards).toBe(0);
  });

  it('drops the whole clause from the reply when the reversed row was a payout', async () => {
    // Subject is an UNRECOGNISED payout: every reason src/ actually emits now carries an
    // entry, so the only rows the suppression still governs are the ones a future feature
    // will ship before anyone updates the table.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: 40 }, 'unknown-payout-reason', 100);
    const payout = ctx.db.select().from(schema.txLog).all().at(-1)!;
    const i = fakeCommand({ name: 'admin', sub: 'reverse', user: 'owner',
      options: { user: 'u1', tx: payout.id } });
    await adminModule.commands[0].execute(ctx, i.asChatInput());
    const text = await confirm(ctx, i);
    expect(text).toMatch(/reversed/i);
    expect(text).not.toMatch(/unrecognised/i);
    expect(text).not.toMatch(/not undone/i);
    expect(cashOf(ctx, 'u1')).toBe(500);
  });

  it('queues a note to the player when one is given, and keeps it on the row', () => {
    const ctx = makeCtx();
    const charge = seed(ctx);
    const out = adminReverse(ctx, 'u1', charge.id, 'double-charged by a stale button');
    expect(out.notified).toBe(true);
    expect(ctx.notifications.map((n) => n.message).join(' ')).toMatch(/stale button/);
    expect(reversalOf(ctx, charge.id)!.note).toBe('double-charged by a stale button');
  });

  it('collapses a note’s interior whitespace so it cannot inject a ledger line', () => {
    // The ledger renders one row per line. A note carrying a newline puts a line of the
    // operator's own text into the middle of the embed, indistinguishable from a real row.
    const ctx = makeCtx();
    const charge = seed(ctx);
    adminReverse(ctx, 'u1', charge.id, 'refund\n`#999` `landmark:6` -160,000,000 cash');
    expect(reversalOf(ctx, charge.id)!.note).not.toContain('\n');
    // The harm, not just the character: the page must carry exactly one line per row.
    const description = ledgerPayload(ctx, 'u1', 1).embeds[0].data.description!;
    expect(description.split('\n')).toHaveLength(ctx.db.select().from(schema.txLog).all().length);
  });

  it('caps the note it stores', () => {
    // The note is rendered into /admin ledger's embed description, which Discord caps at
    // 4096 characters — a page of uncapped notes would overflow it and reject the reply.
    const ctx = makeCtx();
    const charge = seed(ctx);
    adminReverse(ctx, 'u1', charge.id, 'x'.repeat(500));
    expect(reversalOf(ctx, charge.id)!.note).toHaveLength(200);
  });

  it('keeps the reversal committed when the notification throws', () => {
    const ctx = makeCtx();
    const charge = seed(ctx);
    ctx.notify = () => Promise.reject(new Error('DMs closed'));
    expect(() => adminReverse(ctx, 'u1', charge.id, 'here you go')).not.toThrow();
    // The money moved even though telling the player failed.
    expect(cashOf(ctx, 'u1')).toBe(500);
    expect(reversalOf(ctx, charge.id)).toBeDefined();
  });

  it('replies through the command layer, saying the note was queued rather than sent', async () => {
    const ctx = makeCtx();
    const charge = seed(ctx);
    const i = fakeCommand({ name: 'admin', sub: 'reverse', user: 'owner',
      options: { user: 'u1', tx: charge.id, note: 'double-charged by a stale button' } });
    await adminModule.commands[0].execute(ctx, i.asChatInput());
    const text = await confirm(ctx, i);
    expect(text).toMatch(/does not remove or restore a lot/i);
    // Delivery depends on the player's routing and mute settings, so the reply must claim
    // only that the note was queued.
    expect(text).toMatch(/queued/i);
    expect(text).not.toMatch(/\bsent\b/i);
    expect(cashOf(ctx, 'u1')).toBe(500);
  });

  it('names the row, the amount and the resulting balance in the confirmation', async () => {
    // The operator's last chance to notice a mistyped id. The redundant `user` option cannot
    // catch a transposed digit that still lands on a row belonging to the RIGHT player, and a
    // reply reading only "Reversed for @player" is indistinguishable from success whichever
    // row was hit — two reversals in a row produced identical text.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    adminGive(ctx, 'u1', { cash: 9_000_000 });                      // -> 9,000,500
    ctx.economy.apply('u1', { cash: -5_000_000 }, 'landmark:1', 100);      // -> 4,000,500
    const charge = ctx.db.select().from(schema.txLog).all().at(-1)!;
    const i = fakeCommand({ name: 'admin', sub: 'reverse', user: 'owner',
      options: { user: 'u1', tx: charge.id } });
    await adminModule.commands[0].execute(ctx, i.asChatInput());
    const text = await confirm(ctx, i);
    expect(text).toContain(`#${charge.id}`);                 // which row
    expect(text).toContain('+5,000,000 cash');               // what moved
    expect(text).toContain('9,000,500 cash · 0 shards');     // what they hold now
  });

  it('shows a clawback as a negative, so reversing the wrong row is visible in the reply', async () => {
    // The dangerous mistype is not an unknown id — it is a valid one on the right player that
    // happens to be a PAYOUT, where the reversal takes cash out instead of handing it back.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');
    ctx.economy.apply('u1', { cash: 40 }, 'collect', 100);                 // -> 540
    const payout = ctx.db.select().from(schema.txLog).all().at(-1)!;
    const i = fakeCommand({ name: 'admin', sub: 'reverse', user: 'owner',
      options: { user: 'u1', tx: payout.id } });
    await adminModule.commands[0].execute(ctx, i.asChatInput());
    const text = await confirm(ctx, i);
    expect(text).toContain('-40 cash');
    expect(text).toContain('500 cash · 0 shards');
  });

  it('reports the food it moved by name, and the stack the player is left holding', () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'One');                                     // 10 ferns
    ctx.economy.apply('u1', { foods: { ferns: -2 } }, 'feed:trex', 100);    // -> 8
    const foodRow = ctx.db.select().from(schema.txLog).all().find((r) => r.foodId !== null)!;
    const out = adminReverse(ctx, 'u1', foodRow.id);
    expect(out.moved).toBe('+2 Ferns');
    expect(out.balance).toContain('10 Ferns');
    expect(out.txId).toBe(foodRow.id);
  });

  it('answers a refusal ephemerally through the command layer instead of throwing', async () => {
    const ctx = makeCtx();
    const charge = seed(ctx);
    getOrCreateUser(ctx, 'u2', 'Two');
    const i = fakeCommand({ name: 'admin', sub: 'reverse', user: 'owner',
      options: { user: 'u2', tx: charge.id } });
    await adminModule.commands[0].execute(ctx, i.asChatInput());
    expect(replyText(i.replies[0])).toMatch(/different player/i);
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    expect(cashOf(ctx, 'u2')).toBe(500);
  });
});
