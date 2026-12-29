import { parkControlKey } from '../src/modules/park/control-key.js';
import { confirmLot } from './lot-confirm.js';
import { seedTradeParks } from './trade-park.js';
import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import type { ButtonInteraction } from 'discord.js';
import { makeCtx, fakeCommand, fakeButton, replyText } from './harness.js';
import { confirmRescue } from './rescue-confirm.js';
import { schema } from '../src/core/db/index.js';
import { getOrCreateUser, toClockDinos } from '../src/modules/park/service.js';
import { parkModule } from '../src/modules/park/index.js';
import { hatcheryModule } from '../src/modules/hatchery/index.js';
import { careModule } from '../src/modules/care/index.js';
import { tradingModule } from '../src/modules/trading/index.js';
import { expeditionsModule } from '../src/modules/expeditions/index.js';
import { adminModule } from '../src/modules/admin/index.js';
import { settingsModule } from '../src/modules/settings/index.js';
import { eggHatchHandler, type Sender, type NotifyPayload } from '../src/core/notify.js';
import { sellDino } from '../src/modules/shop/shards.js';
import { accruedIncome, incomeBetween, comfortAt, type ClockDino } from '../src/core/clock.js';
import { RARITY } from '../src/data/rarity.js';
import { PADDOCKS } from '../src/data/paddocks.js';
import { getSpecies } from '../src/data/species/index.js';
import { battlesModule } from '../src/modules/battles/index.js';
import { runFight, BattleError } from '../src/modules/battles/service.js';
import { chapterUnlocked, STAGES, type ProgressMap } from '../src/data/battle/chapters/index.js';
import { locksFor } from '../src/core/locks.js';
import { ENERGY_CAP, ENERGY_REGEN_MS } from '../src/data/battle/constants.js';
import { guestsModule } from '../src/modules/guests/index.js';
import { ATTRACTIONS } from '../src/data/attractions.js';
import { ATTENDANCE_MILESTONES } from '../src/data/attendance.js';
import { readStat } from '../src/core/stats.js';

// This file is the regression net over six risky time/state couplings that
// per-command unit tests miss because they only ever exercise one command at
// a time. Each coupling only shows up when a SEQUENCE of commands share state
// across a time jump — see the comment on each `it` for the specific
// invariant it pins.

const H = 3_600_000;
const paddockKindFor = (diet: string) => Object.keys(PADDOCKS).find((k) => PADDOCKS[k].diet === diet)!;

// Method-shorthand `execute(...)` (not `execute: (...) => ...`) is checked
// bivariantly by TS regardless of strictFunctionTypes, so every module's
// concrete `execute(ctx: Ctx, i: ChatInputCommandInteraction)` structurally
// satisfies this looser shape without per-call-site casts.
type AnyModule = { commands: Array<{ data: { name: string }; execute(c: unknown, i: unknown): Promise<void> }> };
async function dispatch(ctx: ReturnType<typeof makeCtx>, module: AnyModule, name: string, opts: Parameters<typeof fakeCommand>[0]) {
  const i = fakeCommand(opts);
  await module.commands.find((c) => c.data.name === name)!.execute(ctx, i.asChatInput());
  if (module === parkModule && (name === 'build' || name === 'upgrade')) {
    await confirmLot(ctx, opts.user, i.replies[0]);
  }
  return i;
}
async function click(ctx: unknown, module: { components: Array<{ prefix: string; execute(c: unknown, i: unknown): Promise<void> }> }, customId: string, user: string) {
  const b = fakeButton({ customId, user });
  await module.components.find((c) => c.prefix === customId.split(':')[0])!.execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
  return b;
}
// /feed replies carry an embed (carePayload), not a plain `content` string —
// replyText() only reads `.content`, so success replies need the description instead.
function embedText(r: unknown): string {
  const payload = r as { embeds?: Array<{ toJSON(): { description?: string } }> };
  return payload.embeds?.[0]?.toJSON().description ?? '';
}
// Notifications are NotifyPayloads since the Sender widening: the merged <@id>
// ping lives on `content`, the message body may live in an embed.
const notifyContent = (p: NotifyPayload): string => (typeof p === 'string' ? p : p.content ?? '');

describe('journeys', () => {
  it('spine: /incubate → time → /hatch → crack → /dino assign → time → park:collect', async () => {
    const ctx = makeCtx(); ctx.setNow(1000);
    await dispatch(ctx, parkModule, 'park', { name: 'park', sub: 'view', user: 'p1' });
    // Owner grants the raw materials through the admin command layer.
    await dispatch(ctx, adminModule, 'admin', {
      name: 'admin', sub: 'give', user: 'owner',
      options: { user: 'p1', 'egg-rarity': 'common', cash: 100_000 },
    });
    const egg = ctx.db.select().from(schema.eggs).all()[0];
    await dispatch(ctx, hatcheryModule, 'incubate', { name: 'incubate', user: 'p1', options: { egg: egg.id } });
    ctx.setNow(1000 + RARITY.common.incubationMs + 1);
    const hatch = await dispatch(ctx, hatcheryModule, 'hatch', { name: 'hatch', user: 'p1', options: { egg: egg.id } });
    expect(JSON.stringify(hatch.replies[0])).toContain(`hatch:crack:${egg.id}`);
    const crack = await click(ctx, hatcheryModule, `hatch:crack:${egg.id}`, 'p1');
    expect(replyText(crack.replies[0]) || JSON.stringify(crack.replies[0])).toBeTruthy();
    const dino = ctx.db.select().from(schema.dinos).all()[0];
    expect(dino).toBeTruthy();
    // hatchEgg (src/modules/hatchery/service.ts) sets hunger: 100, lastFedAt: ctx.now() —
    // the freshly hatched dino is already "fed", so no /feed dispatch is needed here.
    // Build a matching paddock and assign through the command layer.
    const diet = getSpecies(dino.speciesId).diet;
    await dispatch(ctx, parkModule, 'build', { name: 'build', user: 'p1', options: { kind: paddockKindFor(diet) } });
    const lot = ctx.db.select().from(schema.lots).all()[0];
    const assign = await dispatch(ctx, parkModule, 'dino', {
      name: 'dino', sub: 'assign', user: 'p1', options: { dino: dino.id, lot: lot.id },
    });
    expect(replyText(assign.replies[0])).toContain('Assigned');
    const collectFrom = ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!.cash;
    ctx.setNow(ctx.now() + 2 * H);
    const collect = await click(ctx, parkModule, `park:collect:p1:${parkControlKey(ctx, 'p1')}`, 'p1');
    expect(embedText(collect.replies[0])).toContain('Collected');
    expect(ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!.cash)
      .toBeGreaterThan(collectFrom);
  });

  it('collect preserves the pre-feed segment and prices only later time at the new hunger', async () => {
    const ctx = makeCtx(); ctx.setNow(0);
    await dispatch(ctx, parkModule, 'park', { name: 'park', sub: 'view', user: 'p1' });
    await dispatch(ctx, adminModule, 'admin', {
      name: 'admin', sub: 'give', user: 'owner',
      options: { user: 'p1', 'dino-species': 'triceratops', cash: 100_000, 'food-item': 'royal_greens', 'food-qty': 50 },
    });
    const dino = ctx.db.select().from(schema.dinos).all()[0];
    await dispatch(ctx, parkModule, 'build', { name: 'build', user: 'p1', options: { kind: paddockKindFor('herbivore') } });
    const lot = ctx.db.select().from(schema.lots).all()[0];
    await dispatch(ctx, parkModule, 'dino', { name: 'dino', sub: 'assign', user: 'p1', options: { dino: dino.id, lot: lot.id } });
    ctx.setNow(28 * H);
    await click(ctx, parkModule, `park:collect:p1:${parkControlKey(ctx, 'p1')}`, 'p1');
    const opening = toClockDinos(ctx, 'p1');
    const preFeed = opening.user.pendingParkCash + incomeBetween(opening.clockDinos, 0, 28 * H, 30 * H);
    ctx.setNow(30 * H);
    const feed = await dispatch(ctx, careModule, 'feed', {
      name: 'feed', sub: 'one', user: 'p1', options: { dino: dino.id, food: 'royal_greens' },
    });
    expect(embedText(feed.replies[0])).toContain('Fed');
    ctx.setNow(35 * H);
    const row = ctx.db.select().from(schema.dinos).all()[0];
    const lotRow = ctx.db.select().from(schema.lots).all()[0];
    const clockDino: ClockDino = {
      species: getSpecies(row.speciesId), paddock: PADDOCKS[lotRow.kind], decor: lotRow.decor,
      hungerAtFed: row.hunger, lastFedAt: row.lastFedAt, escapedAt: row.escapedAt,
      traits: row.traits,
    };
    const user = ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!;
    const expected = Math.floor(preFeed + incomeBetween([clockDino], 0, 30 * H, ctx.now()));
    expect(expected).not.toBe(accruedIncome([clockDino], 0, 8, 28 * H, ctx.now()));
    const before = user.cash;
    const collect = await click(ctx, parkModule, `park:collect:p1:${parkControlKey(ctx, 'p1')}`, 'p1');
    expect(embedText(collect.replies[0])).toContain('Collected');
    const after = ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!.cash;
    expect(after - before).toBe(expected);

    // Knee guard (coupling #2): a naive two-point trapezoid across a window that
    // STRADDLES the hunger-100 knee must NOT equal accruedIncome's piecewise result,
    // or a future "simplify the integration" refactor could silently drop the knee
    // and this test wouldn't catch it. The command-collect window [28h,35h] never
    // reaches the knee (knee = lastFedAt(30h) + (150-100)/100*48h = 54h), so the
    // guard uses a DIRECT window [52h, 60h] that brackets 54h — no command dispatch
    // needed, it pins accruedIncome's piecewise property against the same dino row.
    const windowStartH = 52; const windowEndH = 60;
    const piecewise = accruedIncome([clockDino], 0, 48, windowStartH * H, windowEndH * H);
    const naive = Math.floor(
      ((comfortAt(clockDino, windowStartH * H) + comfortAt(clockDino, windowEndH * H)) / 2)
      * (windowEndH - windowStartH) * RARITY[getSpecies(row.speciesId).rarity].incomePerHr);
    expect(naive).not.toBe(piecewise);
  });

  it('escape loop: starve → interaction settles → /rescue → feeding and earning resume', async () => {
    // Pins coupling #3 (audit): escapedAt is only STAMPED when some interaction calls
    // settleEscapes (e.g. /feed, /dino, /park) — it is not a live background clock.
    // /rescue must clear it and let /feed and park:collect work again immediately.
    const ctx = makeCtx(); ctx.setNow(0);
    await dispatch(ctx, parkModule, 'park', { name: 'park', sub: 'view', user: 'p1' });
    await dispatch(ctx, adminModule, 'admin', {
      name: 'admin', sub: 'give', user: 'owner',
      options: { user: 'p1', 'dino-species': 'triceratops', cash: 100_000, 'food-item': 'ferns', 'food-qty': 50 },
    });
    const dino = ctx.db.select().from(schema.dinos).all()[0];
    await dispatch(ctx, parkModule, 'build', { name: 'build', user: 'p1', options: { kind: paddockKindFor('herbivore') } });
    const lot = ctx.db.select().from(schema.lots).all()[0];
    await dispatch(ctx, parkModule, 'dino', { name: 'dino', sub: 'assign', user: 'p1', options: { dino: dino.id, lot: lot.id } });
    ctx.setNow(60 * H);   // far past escape (comfort floor + grace)
    const feedBlocked = await dispatch(ctx, careModule, 'feed', {
      name: 'feed', sub: 'one', user: 'p1', options: { dino: dino.id },
    });
    expect(replyText(feedBlocked.replies[0])).toContain('escaped');
    expect(ctx.db.select().from(schema.dinos).all()[0].escapedAt).not.toBeNull();
    const rescue = await dispatch(ctx, careModule, 'rescue', {
      name: 'rescue', user: 'p1', options: { dino: dino.id },
    });
    expect(embedText(await confirmRescue(ctx, 'p1', rescue.replies[0]))).toContain('Recaptured');
    const feedOk = await dispatch(ctx, careModule, 'feed', {
      name: 'feed', sub: 'one', user: 'p1', options: { dino: dino.id },
    });
    expect(embedText(feedOk.replies[0])).toContain('Fed');
    ctx.db.update(schema.users).set({ lastCollectAt: ctx.now() }).where(eq(schema.users.discordId, 'p1')).run();
    ctx.setNow(62 * H);
    const collect = await click(ctx, parkModule, `park:collect:p1:${parkControlKey(ctx, 'p1')}`, 'p1');
    expect(embedText(collect.replies[0])).toContain('Collected');
  });

  it('trade expiry: /trade offer → +25h → /trade accept fails expired and the dino unlocks', async () => {
    // Pins coupling #4 (audit): trade escrow must lapse even when nobody ever explicitly
    // declines or cancels. Escrow is now derived (src/core/locks.ts), so it is gone the
    // moment the clock passes TRADE_EXPIRY_MS; expireStale only flips the row's status
    // for /trade list, and it still runs at the top of every /trade dispatch.
    const ctx = makeCtx(); ctx.setNow(0);
    getOrCreateUser(ctx, 'a', 'a'); getOrCreateUser(ctx, 'b', 'b');
    seedTradeParks(ctx);
    const dino = ctx.db.insert(schema.dinos).values({
      userId: 'a', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    const offer = await dispatch(ctx, tradingModule, 'trade', {
      name: 'trade', sub: 'offer', user: 'a', options: { user: 'b', 'give-dinos': String(dino.id) },
    });
    const offerEmbed = (offer.replies[0] as { embeds: Array<{ toJSON(): { title?: string } }> }).embeds[0].toJSON();
    expect(offerEmbed.title).toContain('Trade');
    expect(locksFor(ctx, 'a').dinos.has(dino.id)).toBe(true);
    const trade = ctx.db.select().from(schema.trades).all()[0];
    ctx.setNow(25 * H);
    // Escrow is already gone here, BEFORE any command runs — nothing swept it.
    expect(locksFor(ctx, 'a').dinos.has(dino.id)).toBe(false);
    expect(ctx.db.select().from(schema.trades).all()[0].status).toBe('pending');
    const accept = await dispatch(ctx, tradingModule, 'trade', {
      name: 'trade', sub: 'accept', user: 'b', options: { id: trade.id },
    });
    // expireStale runs at the top of the accept execute, so the status is already
    // 'expired' when the accept path evaluates — either rejection message is a
    // valid pin; the DB assertions below are the real invariant.
    expect(replyText(accept.replies[0])).toMatch(/expired|no longer open/);
    expect(ctx.db.select().from(schema.trades).all()[0].status).toBe('expired');
    expect(locksFor(ctx, 'a').dinos.has(dino.id)).toBe(false);
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, dino.id)).get()?.userId).toBe('a');
  });

  it('shard funnel: /trade offer egg → accept → incubate → crack → /sell pays 0 shards', async () => {
    // The alt-to-main funnel one hatch-step removed. Trading flags the EGG via_trade;
    // before the fix hatchEgg dropped the flag and the hatchling sold at full shard value.
    const ctx = makeCtx(); ctx.setNow(1000);
    getOrCreateUser(ctx, 'a', 'a'); getOrCreateUser(ctx, 'b', 'b');
    seedTradeParks(ctx);
    const egg = ctx.db.insert(schema.eggs)
      .values({ userId: 'a', rarity: 'rare', source: 'expedition', obtainedAt: 0 }).returning().get();

    await dispatch(ctx, tradingModule, 'trade', {
      name: 'trade', sub: 'offer', user: 'a', options: { user: 'b', 'give-eggs': String(egg.id) },
    });
    const t = ctx.db.select().from(schema.trades).where(eq(schema.trades.fromUser, 'a')).get()!;
    await dispatch(ctx, tradingModule, 'trade', {
      name: 'trade', sub: 'accept', user: 'b', options: { id: t.id },
    });
    const moved = ctx.db.select().from(schema.eggs).where(eq(schema.eggs.id, egg.id)).get()!;
    expect(moved.userId).toBe('b');
    expect(moved.viaTrade).toBe(true);
    // Accepting resolves the trade, so escrow lapses for both sides and 'b' can incubate it.
    expect(locksFor(ctx, 'a').eggs.has(egg.id)).toBe(false);
    expect(locksFor(ctx, 'b').eggs.has(egg.id)).toBe(false);

    await dispatch(ctx, hatcheryModule, 'incubate', { name: 'incubate', user: 'b', options: { egg: egg.id } });
    ctx.setNow(ctx.now() + RARITY.rare.incubationMs + 1);
    await click(ctx, hatcheryModule, `hatch:crack:${egg.id}`, 'b');

    const receipt = ctx.db.select().from(schema.hatchReceipts).where(eq(schema.hatchReceipts.eggId, egg.id)).get()!;
    const dino = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, receipt.dinoId)).get()!;
    expect(dino.userId).toBe('b');
    expect(dino.viaTrade).toBe(true);
    const sale = sellDino(ctx, 'b', dino.id);
    expect(sale.shards).toBe(0);
    expect(sale.cash).toBeGreaterThan(0);        // cash still flows; only shards are denied
  });

  it('notification chain: /settings channel → /incubate → tick → channel ping; hatched egg → no ping', async () => {
    // Pins coupling #5 (audit): the scheduler → handler → Sender chain end-to-end,
    // through the real /settings channel config and the real /incubate enqueue —
    // and the skip-guard that a timer whose referent (the egg) is already gone by
    // the time it fires must not notify (hatchEgg deletes the egg row on crack).
    const ctx = makeCtx(); ctx.setNow(0);
    await dispatch(ctx, parkModule, 'park', { name: 'park', sub: 'view', user: 'p1' });
    const sent: Array<{ channelId: string; payload: NotifyPayload }> = [];
    const sender: Sender = {
      channelSend: async (channelId, payload) => { sent.push({ channelId, payload }); },
      dmSend: async () => { throw new Error('DM should not be used when the channel works'); },
    };
    ctx.scheduler.register('egg_hatch', eggHatchHandler(sender, ctx));
    await dispatch(ctx, settingsModule, 'settings', {
      name: 'settings', sub: 'channel', user: 'mod', guild: 'g1', options: { channel: 'notify-chan' },
    });
    await dispatch(ctx, adminModule, 'admin', {
      name: 'admin', sub: 'give', user: 'owner', options: { user: 'p1', 'egg-rarity': 'common' },
    });
    const egg = ctx.db.select().from(schema.eggs).all()[0];
    await dispatch(ctx, hatcheryModule, 'incubate', {
      name: 'incubate', user: 'p1', guild: 'g1', options: { egg: egg.id },
    });
    ctx.setNow(RARITY.common.incubationMs + 1);
    const fired = await ctx.scheduler.tick(ctx.now());
    expect(fired).toBe(1);
    expect(sent).toHaveLength(1);
    const notified = sent[0].payload as { embeds?: Array<{ toJSON(): { thumbnail?: { url: string } } }>; files?: Array<{ name?: string | null }> };
    // Seeded on the egg's row id, so this is egg #1's face rather than the base.
    // The variant is deterministic — the same id always resolves here.
    expect(notified.embeds![0].toJSON().thumbnail?.url).toBe('attachment://common-v3.webp');
    expect(notified.files!.map((f) => f.name)).toContain('common-v3.webp');
    expect(sent[0].channelId).toBe('notify-chan');
    expect(notifyContent(sent[0].payload)).toContain('<@p1>');
    expect(JSON.stringify(sent[0].payload)).toContain('ready to hatch');
    // Skip-guard: an egg hatched before its timer fires must not ping.
    sent.length = 0;
    await dispatch(ctx, adminModule, 'admin', {
      name: 'admin', sub: 'give', user: 'owner', options: { user: 'p1', 'egg-rarity': 'common' },
    });
    const egg2 = ctx.db.select().from(schema.eggs).all().find((e) => e.incubationStartedAt === null)!;
    await dispatch(ctx, hatcheryModule, 'incubate', {
      name: 'incubate', user: 'p1', guild: 'g1', options: { egg: egg2.id },
    });
    ctx.setNow(ctx.now() + RARITY.common.incubationMs + 1);
    await dispatch(ctx, hatcheryModule, 'hatch', { name: 'hatch', user: 'p1', options: { egg: egg2.id } });
    await click(ctx, hatcheryModule, `hatch:crack:${egg2.id}`, 'p1');   // egg row deleted
    await ctx.scheduler.tick(ctx.now());
    expect(sent).toHaveLength(0);
  });

  it('rating: play raises ratingHighWater monotonically; locked site gate holds', async () => {
    // Pins coupling #6 (audit): ratingHighWater is a running max recomputed as a
    // side effect of ordinary play (build/assign/feed), NOT a value a player can set
    // directly — and it must never decrease even as live comfort decays, because it
    // gates lot slots / sites / shop / mythic eggs permanently once earned.
    const ctx = makeCtx(); ctx.setNow(0);
    await dispatch(ctx, parkModule, 'park', { name: 'park', sub: 'view', user: 'p1' });
    await dispatch(ctx, adminModule, 'admin', {
      name: 'admin', sub: 'give', user: 'owner',
      options: { user: 'p1', 'dino-species': 'triceratops', cash: 500_000, 'food-item': 'ferns', 'food-qty': 99 },
    });
    const before = ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!;
    expect(before.ratingHighWater).toBeGreaterThanOrEqual(0);
    const dino = ctx.db.select().from(schema.dinos).all()[0];
    await dispatch(ctx, parkModule, 'build', { name: 'build', user: 'p1', options: { kind: paddockKindFor('herbivore') } });
    const lot = ctx.db.select().from(schema.lots).all()[0];
    await dispatch(ctx, parkModule, 'dino', { name: 'dino', sub: 'assign', user: 'p1', options: { dino: dino.id, lot: lot.id } });
    await dispatch(ctx, careModule, 'feed', { name: 'feed', sub: 'all', user: 'p1' });
    const played = ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!;
    expect(played.ratingHighWater).toBeGreaterThan(0);
    // Monotonic: let comfort decay, trigger a recompute via another build; the
    // live rating may drop but the high water must not.
    ctx.setNow(40 * H);
    await dispatch(ctx, parkModule, 'build', { name: 'build', user: 'p1', options: { kind: paddockKindFor('carnivore') } });
    const decayed = ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!;
    expect(decayed.ratingHighWater).toBeGreaterThanOrEqual(played.ratingHighWater);
    // Gate: volcano_core needs ★8.0 (unlock 800) — far above this park.
    expect(decayed.ratingHighWater).toBeLessThan(800);
    const gated = await dispatch(ctx, expeditionsModule, 'expedition', {
      name: 'expedition', sub: 'start', user: 'p1', options: { site: 'volcano_core' },
    });
    expect(replyText(gated.replies[0])).toContain('not unlocked');
  });

  it('battles: grant squad → ch.2 locked → clear ch.1 → boss egg → gates → energy drain/regen', async () => {
    const ctx = makeCtx(); ctx.setNow(1000);
    await dispatch(ctx, parkModule, 'park', { name: 'park', sub: 'view', user: 'p1' });
    // Derived, not a hand-picked literal: ENERGY_CAP ticks of ENERGY_REGEN_MS
    // always reaches a full pool regardless of the starting level, so a
    // future regen rebalance can't silently invalidate a hardcoded "100min".
    const fullRegenMs = ENERGY_CAP * ENERGY_REGEN_MS;
    // Squad through the admin command layer; max battle level so chapter-1 wins are certain.
    for (const species of ['tyrannosaurus', 'triceratops', 'velociraptor']) {
      await dispatch(ctx, adminModule, 'admin', {
        name: 'admin', sub: 'give', user: 'owner',
        options: { user: 'p1', 'dino-species': species, cash: 1000 },
      });
    }
    const ids = ctx.db.select().from(schema.dinos).all().map((d) => d.id);
    expect(ids).toHaveLength(3);
    ctx.db.update(schema.dinos).set({ battleXp: 10_000 }).run();
    // Rating high-water clears amber_ridge's site gate (300) but not frozen_cliffs' (500).
    ctx.db.update(schema.users).set({ ratingHighWater: 300 }).where(eq(schema.users.discordId, 'p1')).run();

    // Chapters overview renders; page 2 (amber_ridge) reads locked — its boss precondition is unmet.
    const overview = await dispatch(ctx, battlesModule, 'battle', { name: 'battle', sub: 'chapters', user: 'p1' });
    expect(overview.replies.length).toBeGreaterThan(0);
    const page2 = await click(ctx, battlesModule, 'battle:chapter:p1:1', 'p1');
    expect(JSON.stringify(page2.replies[0])).toMatch(/🔒|[Ll]ocked/);

    // First fight through the command layer: exactly 4 cinematic frames (deferReply + 4 editReply).
    const before = ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!;
    const fight = await dispatch(ctx, battlesModule, 'battle', {
      name: 'battle', sub: 'fight', user: 'p1',
      options: { stage: 'coastal_dig_1', dino1: ids[0], dino2: ids[1], dino3: ids[2] },
    });
    expect(fight.replies).toHaveLength(4);
    const prog1 = ctx.db.select().from(schema.battleProgress).all().find((r) => r.stageId === 'coastal_dig_1')!;
    expect(prog1.stars).toBeGreaterThanOrEqual(1);
    expect(prog1.firstClearedAt).not.toBeNull();
    expect(prog1.attempts).toBe(1);
    const afterWin = ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!;
    expect(afterWin.cash).toBeGreaterThan(before.cash);                       // star-scaled reward paid
    expect(afterWin.shards).toBeGreaterThan(before.shards);                   // first-clear shards paid
    for (const d of ctx.db.select().from(schema.dinos).all()) expect(d.battleXp).toBeGreaterThan(10_000);

    // Replay: attempts increment, stars only move up, first-clear stamp and shards never repeat.
    ctx.setNow(ctx.now() + fullRegenMs);   // full energy again
    await dispatch(ctx, battlesModule, 'battle', {
      name: 'battle', sub: 'fight', user: 'p1',
      options: { stage: 'coastal_dig_1', dino1: ids[0], dino2: ids[1], dino3: ids[2] },
    });
    const prog2 = ctx.db.select().from(schema.battleProgress).all().find((r) => r.stageId === 'coastal_dig_1')!;
    expect(prog2.attempts).toBe(2);
    expect(prog2.stars).toBeGreaterThanOrEqual(prog1.stars);
    expect(prog2.firstClearedAt).toBe(prog1.firstClearedAt);
    expect(ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!.shards).toBe(afterWin.shards);

    // Grind to the boss through the service layer (same pipeline the command wraps).
    for (const stageId of ['coastal_dig_2', 'coastal_dig_3', 'coastal_dig_4', 'coastal_dig_boss']) {
      ctx.setNow(ctx.now() + fullRegenMs);   // regen to cap between fights
      const out = runFight(ctx, 'p1', stageId, ids);
      expect(out.won).toBe(true);
    }
    // Boss first clear inserted exactly one battle-sourced egg — not zero.
    // (Existence only: the boss has been fought exactly once so far, so this
    // alone can't distinguish a correct firstClear gate from one that would
    // drop an egg on every win. The replay right below is what proves that.)
    const bossEggs = ctx.db.select().from(schema.eggs).all().filter((e) => e.source === 'battle');
    expect(bossEggs).toHaveLength(1);

    // Refight coastal_dig_boss — already cleared — with a single fresh,
    // unleveled dino it cannot beat (lvl.1 common vs. the boss's lvl.4,
    // 2.5x-HP/1.2x-ATK rare): a genuine loss, a raw score STRICTLY LOWER
    // (0 stars) than the stored value (3, from the maxed-squad clear above).
    // One fight proves two things the maxed-squad replay on coastal_dig_1
    // above could not (that replay tied at 3 stars both times, and only hit
    // coastal_dig_1, never the boss stage):
    //   1. stars: Math.max(row.stars, stars) — the stored star count must
    //      hold at its earlier high, not get overwritten down to this run's
    //      lower score.
    //   2. the boss-egg insert is gated on firstClear, not "stage has a
    //      boss and I won (or even just fought) it" — a second clear of the
    //      SAME boss stage must never add a second egg.
    await dispatch(ctx, adminModule, 'admin', {
      name: 'admin', sub: 'give', user: 'owner',
      options: { user: 'p1', 'dino-species': 'compsognathus' },
    });
    const weakDinoId = ctx.db.select().from(schema.dinos).all().find((d) => d.speciesId === 'compsognathus')!.id;
    const bossProgBefore = ctx.db.select().from(schema.battleProgress).all().find((r) => r.stageId === 'coastal_dig_boss')!;
    const weakOutcome = runFight(ctx, 'p1', 'coastal_dig_boss', [weakDinoId]);
    expect(weakOutcome.won).toBe(false);                              // confirms this run really did score lower
    const bossProgAfter = ctx.db.select().from(schema.battleProgress).all().find((r) => r.stageId === 'coastal_dig_boss')!;
    expect(bossProgAfter.stars).toBe(bossProgBefore.stars);           // capped at the earlier max, not overwritten to 0
    expect(bossProgAfter.attempts).toBe(bossProgBefore.attempts + 1);
    expect(ctx.db.select().from(schema.eggs).all().filter((e) => e.source === 'battle')).toHaveLength(1);

    // Repeat a WIN on the same already-cleared boss (maxed squad — a
    // certain win). The loss above only proves the coarse mutation
    // `if (stage.boss && firstClear)` -> `if (stage.boss)`, which fires on
    // ANY fight, win or lose. It can't catch the narrower, more realistic
    // regression where the win-requirement survives but "not already
    // cleared" is dropped (e.g. `if (stage.boss && won)`, or
    // `firstClear = won`) — that only shows up on a repeat WIN, which
    // nothing before this point in the journey exercises.
    ctx.setNow(ctx.now() + fullRegenMs);   // boss costs 3; the losing replay above spent some of the pool
    const repeatWin = runFight(ctx, 'p1', 'coastal_dig_boss', ids);
    expect(repeatWin.won).toBe(true);
    expect(ctx.db.select().from(schema.eggs).all().filter((e) => e.source === 'battle')).toHaveLength(1);

    // Coverage gap: every existing /battle chapters + stage-autocomplete test
    // starts from a brand-new user (empty progress map, frontier chapter 1).
    // Re-drive the real command/button surface now that chapter 1 is actually
    // cleared and confirm the VIEW reflects it — not just the pure gate
    // function exercised below.
    const embedJson = (r: unknown) => (r as {
      embeds?: Array<{ toJSON(): { title?: string; description?: string; fields?: Array<{ name: string; value: string }> } }>;
    }).embeds?.[0]?.toJSON() ?? {};

    // Same page-2 (amber_ridge) request that read locked before chapter 1 was
    // cleared now reads unlocked: no chapter-lock title suffix, no locked blurb.
    const ch2 = embedJson((await click(ctx, battlesModule, 'battle:chapter:p1:1', 'p1')).replies[0]);
    expect(ch2.title).not.toMatch(/🔒/);
    expect(ch2.description).not.toMatch(/Locked — beat/);

    // Chapter 1's own page shows earned stars for every stage (all 5 cleared),
    // not the pre-clear '🔒' markers.
    const ch1 = embedJson((await click(ctx, battlesModule, 'battle:chapter:p1:0', 'p1')).replies[0]);
    const ch1Stages = ch1.fields?.find((f) => f.name === 'Stages')?.value ?? '';
    expect(ch1Stages).toContain('⭐');
    expect(ch1Stages).not.toContain('🔒');

    // Chapter 3 (frozen_cliffs) still reads locked through the real command
    // path — its own rating gate (500) is untouched at ratingHighWater 300.
    const ch3 = embedJson((await click(ctx, battlesModule, 'battle:chapter:p1:2', 'p1')).replies[0]);
    expect(ch3.title).toMatch(/🔒/);
    expect(ch3.description).toMatch(/Locked — beat/);

    // Gates: ch.2 unlocked; ch.3 locked by the RATING co-gate even with its boss precondition force-met.
    const progress: ProgressMap = new Map(ctx.db.select().from(schema.battleProgress).all()
      .map((r) => [r.stageId, { stars: r.stars, firstClearedAt: r.firstClearedAt }]));
    expect(chapterUnlocked('amber_ridge', progress, 300)).toBe(true);
    progress.set('amber_ridge_boss', { stars: 3, firstClearedAt: ctx.now() });
    expect(chapterUnlocked('frozen_cliffs', progress, 300)).toBe(false);      // 300 < unlockRating 500

    // Drain: refight coastal_dig_1 (cost 1) until the pool refuses.
    let threw: unknown = null;
    for (let n = 0; n < 20 && threw === null; n += 1) {
      try { runFight(ctx, 'p1', 'coastal_dig_1', [ids[0]]); } catch (e) { threw = e; }
    }
    expect(threw).toBeInstanceOf(BattleError);
    expect(ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!.energy).toBe(0);

    // Full regen: the next fight goes straight through from a full pool.
    ctx.setNow(ctx.now() + fullRegenMs);
    const refilled = runFight(ctx, 'p1', 'coastal_dig_1', [ids[0]]);
    expect(refilled.energyAfter).toBe(ENERGY_CAP - STAGES.get('coastal_dig_1')!.energyCost);
  });

  it('guests: a varied roster raises attendance, an attraction moves the high-water, and a milestone claims exactly once', async () => {
    // A fifth progression axis with no end-to-end coverage is exactly the "tests that
    // cannot fail" shape the daily-loop retro flagged — so every expected number below
    // is computed from the real formula's inputs (species count, attraction draw), never
    // copied from a manual run, and the arc drives every number through the real command
    // and button layer rather than calling attendanceOf/recomputeRating directly.
    const ctx = makeCtx(); ctx.setNow(0);
    await dispatch(ctx, parkModule, 'park', { name: 'park', sub: 'view', user: 'p1' });
    const users = () => ctx.db.select().from(schema.users).all().find((u) => u.discordId === 'p1')!;

    // Eight distinct species, four per diet — confirmed against src/data/species/*.ts,
    // not guessed. Granted unassigned; admin give's own recomputeRating cannot move
    // attendance from these alone, since none is paddocked yet.
    const herbivores = ['triceratops', 'gallimimus', 'dryosaurus', 'henodus'];
    const carnivores = ['compsognathus', 'archelon', 'cryolophosaurus', 'dilophosaurus'];
    await dispatch(ctx, adminModule, 'admin', {
      name: 'admin', sub: 'give', user: 'owner',
      options: { user: 'p1', cash: 1_000_000, 'dino-species': herbivores[0] },
    });
    for (const species of [...herbivores.slice(1), ...carnivores]) {
      await dispatch(ctx, adminModule, 'admin', {
        name: 'admin', sub: 'give', user: 'owner', options: { user: 'p1', 'dino-species': species },
      });
    }
    const dinoIdFor = (species: string) =>
      ctx.db.select().from(schema.dinos).all().find((d) => d.speciesId === species)!.id;
    expect(users().attendanceHighWater).toBe(0);

    // Build one paddock per diet (level 1, capacity 2 each) and assign the first two
    // species of each diet — exactly fills both paddocks. Nothing else has moved
    // attendance yet, so this is a clean zero-to-something rise.
    await dispatch(ctx, parkModule, 'build', { name: 'build', user: 'p1', options: { kind: paddockKindFor('herbivore') } });
    await dispatch(ctx, parkModule, 'build', { name: 'build', user: 'p1', options: { kind: paddockKindFor('carnivore') } });
    const herbLot = ctx.db.select().from(schema.lots).all().find((l) => l.kind === paddockKindFor('herbivore'))!;
    const carnLot = ctx.db.select().from(schema.lots).all().find((l) => l.kind === paddockKindFor('carnivore'))!;
    for (const species of [herbivores[0], herbivores[1]]) {
      await dispatch(ctx, parkModule, 'dino', {
        name: 'dino', sub: 'assign', user: 'p1', options: { dino: dinoIdFor(species), lot: herbLot.id },
      });
    }
    for (const species of [carnivores[0], carnivores[1]]) {
      await dispatch(ctx, parkModule, 'dino', {
        name: 'dino', sub: 'assign', user: 'p1', options: { dino: dinoIdFor(species), lot: carnLot.id },
      });
    }
    // 4 species / ATTENDANCE_SPECIES_TARGET(40) * ATTENDANCE_SCALE(1000), no attraction,
    // no Visitor Center — round(1000 * 4/40 * 1 * 1) = 100.
    const afterFour = users().attendanceHighWater;
    expect(afterFour).toBe(100);

    // Upgrade both paddocks to level 2 (capacity 4 each) and assign three more distinct
    // species — 7 total, still short of the first milestone. Attendance must have risen
    // again, by a different amount than the first jump (guards against a stub that
    // always adds a fixed 100 regardless of the real species count).
    await dispatch(ctx, parkModule, 'upgrade', { name: 'upgrade', user: 'p1', options: { lot: herbLot.id } });
    await dispatch(ctx, parkModule, 'upgrade', { name: 'upgrade', user: 'p1', options: { lot: carnLot.id } });
    for (const species of [herbivores[2], herbivores[3]]) {
      await dispatch(ctx, parkModule, 'dino', {
        name: 'dino', sub: 'assign', user: 'p1', options: { dino: dinoIdFor(species), lot: herbLot.id },
      });
    }
    await dispatch(ctx, parkModule, 'dino', {
      name: 'dino', sub: 'assign', user: 'p1', options: { dino: dinoIdFor(carnivores[2]), lot: carnLot.id },
    });
    // 7 species: round(1000 * 7/40) = 175.
    const afterSeven = users().attendanceHighWater;
    expect(afterSeven).toBe(175);
    expect(afterSeven).toBeGreaterThan(afterFour);

    // Build an attraction through /guests build. Species count is unchanged (still 7),
    // so any further movement in the high-water is attributable to the attraction's
    // draw alone — isolating exactly the thing this step exists to prove.
    const beforeAttraction = users().attendanceHighWater;
    const build = await dispatch(ctx, guestsModule, 'guests', {
      name: 'guests', sub: 'build', user: 'p1', options: { attraction: 'picnic_lawn' },
    });
    expect(embedText(build.replies[0])).toContain('250,000 cash');
    const quote = build.replies[0] as { components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
    await click(ctx, guestsModule, quote.components[0].toJSON().components[0].custom_id, 'p1');
    expect(ctx.db.select().from(schema.attractions).all()).toHaveLength(1);
    expect(readStat(ctx, 'p1', 'attractions_built')).toBe(1);
    // draw 6 at level 1 (ATTRACTIONS.picnic_lawn.draw[0]): attraction mult
    // 1 + min(1, 6/210) * 0.6 = 1.0171428571…; round(1000 * 7/40 * that) = 178.
    expect(ATTRACTIONS.picnic_lawn.draw[0]).toBe(6);
    const afterAttraction = users().attendanceHighWater;
    expect(afterAttraction).toBe(178);
    expect(afterAttraction).toBeGreaterThan(beforeAttraction);

    // One more species (the 8th) crosses the first milestone (200): round(1000 * 8/40 *
    // 1.0171428571…) = 203. This is the ONLY thing that changes here — the attraction
    // stays at level 1 — so crossing the milestone is attributable to the roster alone.
    await dispatch(ctx, parkModule, 'dino', {
      name: 'dino', sub: 'assign', user: 'p1', options: { dino: dinoIdFor(carnivores[3]), lot: carnLot.id },
    });
    const afterEight = users().attendanceHighWater;
    expect(afterEight).toBe(203);
    expect(afterEight).toBeGreaterThanOrEqual(ATTENDANCE_MILESTONES[0].at);

    // Claim it through the real button, not the service function directly.
    const milestone = ATTENDANCE_MILESTONES[0];
    const cashBeforeClaim = users().cash;
    const fernsBeforeClaim = ctx.economy.getFoodInventory('p1').ferns ?? 0;
    const claimCard = await dispatch(ctx, guestsModule, 'guests', { name: 'guests', sub: 'claim', user: 'p1' });
    const claimId = JSON.parse(JSON.stringify(claimCard.replies[0])).components[0].components[0].custom_id;
    const claim = await click(ctx, guestsModule, claimId, 'p1');
    expect(JSON.stringify(claim.replies[0])).not.toMatch(/no longer available/i);
    expect(users().cash).toBe(cashBeforeClaim + (milestone.reward.cash ?? 0));
    expect(ctx.economy.getFoodInventory('p1').ferns ?? 0).toBe(fernsBeforeClaim + (milestone.reward.foods?.ferns ?? 0));
    expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(1);

    // A second claim of the SAME milestone must be refused and must pay nothing —
    // the idempotency backstop this whole ladder depends on.
    const cashAfterClaim = users().cash;
    const reclaim = await click(ctx, guestsModule, claimId, 'p1');
    expect(replyText(reclaim.replies[0])).toMatch(/no longer available/i);
    expect(users().cash).toBe(cashAfterClaim);
    expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(1);
  });
});
