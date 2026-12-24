import { describe, it, expect, vi } from 'vitest';
import { eq, and } from 'drizzle-orm';
import { MessageFlags } from 'discord.js';
import { makeDailyCtx as makeCtx, fakeCommand, fakeButton, replyText, testRegistry } from './harness.js';
import { routeInteraction } from '../src/core/router.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { schema } from '../src/core/db/index.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { adminReset } from '../src/modules/admin/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { hubView } from '../src/modules/hub/service.js';
import { SEASON_DAYS, seasonIndexFor } from '../src/core/world.js';
import { seasonView } from '../src/modules/daily/season.js';
import { dailyModule } from '../src/modules/daily/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { track } from '../src/core/stats.js';
import { dayKeyUTC, DAY_MS } from '../src/core/clock.js';
import { QUESTS } from '../src/data/quests.js';
import { ACHIEVEMENTS, TIER_REWARDS, TIER_NAMES } from '../src/data/achievements.js';

type TestCtx = ReturnType<typeof makeCtx>;
type EmbedJson = { description?: string; footer?: { text: string }; fields?: Array<{ name: string; value: string }> };
type EmbedPayload = { embeds: Array<{ toJSON(): EmbedJson }>; flags?: number; files?: Array<{ name?: string | null }> };
type ButtonRow = { toJSON(): { components: Array<{ custom_id: string }> } };
type PagedPayload = EmbedPayload & { components: ButtonRow[]; attachments?: unknown[] };

const dailyCmd = dailyModule.commands.find((c) => c.data.name === 'daily')!;
const achievementsCmd = dailyModule.commands.find((c) => c.data.name === 'achievements')!;
const dailyBtn = dailyModule.components.find((c) => c.prefix === 'daily')!;
const achBtn = dailyModule.components.find((c) => c.prefix === 'ach')!;
const eggsDef = ACHIEVEMENTS.find((a) => a.id === 'eggs_hatched')!;
const explorerDef = ACHIEVEMENTS.find((a) => a.id === 'stages_first_cleared')!;

function rowsFor(ctx: TestCtx, userId: string) {
  return ctx.db.select().from(schema.dailyQuests)
    .where(and(eq(schema.dailyQuests.userId, userId), eq(schema.dailyQuests.dayKey, dayKeyUTC(ctx.now()))))
    .all();
}

function txRows(ctx: TestCtx, userId: string, reason?: string) {
  const rows = ctx.db.select().from(schema.txLog).where(eq(schema.txLog.userId, userId)).all();
  return reason ? rows.filter((r) => r.reason === reason) : rows;
}

describe('progress board visibility', () => {
  it.each(['daily', 'achievements', 'season'])('opens /%s privately in a guild', async name => {
    const ctx = makeCtx();
    const i = fakeCommand({ name, user: 'owner', guild: 'g', createdTimestamp: ctx.now() });
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, embeds: expect.any(Array) });
  });

  it.each([false, true])('pages a guild achievement card with ephemeral=%s', async ephemeral => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'owner', 'Owner');
    const page = fakeButton({ user: 'owner', guild: 'g', ephemeral, customId: `ach:browse:owner:${parkControlKey(ctx, 'owner')}:2` });
    await routeInteraction(ctx, testRegistry, page.asInteraction(), dailyRouterHooks);
    expect(page.replyKinds).toEqual([ephemeral ? 'update' : 'reply']);
    const p = page.replies[0] as PagedPayload;
    expect(p.embeds[0].toJSON().footer?.text).toBe('Page 2/2');
    if (ephemeral) expect(p.attachments).toEqual([]);
    else expect(p.flags).toBe(MessageFlags.Ephemeral);
  });

  it.each(['ach:page:owner:2', 'ach:claimall:owner', 'daily:claim:owner'])('rejects a bystander on an old public %s control before updating their park', async customId => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'other', 'Original');
    const writes = () => ctx.db.$client.prepare('SELECT total_changes() AS n').get();
    const before = writes();
    const i = fakeButton({ customId, user: 'other', guild: 'g', ephemeral: false });
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    expect(i.replyKinds).toEqual(['reply']);
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringMatching(/not your/i) });
    expect(writes()).toEqual(before);
  });
});

describe('/daily hub', () => {
  it('rolls quests on first open, renders 3 quest lines plus a streak field, and replies privately', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    Object.assign(ctx.config.modules, { expeditions: true, hatchery: true });
    const i = fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() });
    await dailyCmd.execute(ctx, i.asChatInput());

    const payload = i.replies[0] as EmbedPayload;
    const embed = payload.embeds[0].toJSON();
    expect(embed.description!.split('\n')).toHaveLength(3);
    expect(embed.fields).toHaveLength(1);
    expect(embed.fields![0].name).toMatch(/Streak: 0 day/);
    expect(embed.fields![0].value).toBe('Next chest at 3 paid quest days.');
    expect(payload.flags).toBe(MessageFlags.Ephemeral);
    expect(rowsFor(ctx, 'u1')).toHaveLength(3);
  });

  it('is idempotent on a second open the same day', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    Object.assign(ctx.config.modules, { expeditions: true, hatchery: true });
    await dailyCmd.execute(ctx, fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() }).asChatInput());
    const first = rowsFor(ctx, 'u1').map((r) => r.questId);
    await dailyCmd.execute(ctx, fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() }).asChatInput());
    expect(rowsFor(ctx, 'u1').map((r) => r.questId)).toEqual(first);
  });

  it('renders a checkmark for a completed quest and a bar for a partial one', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    Object.assign(ctx.config.modules, { expeditions: true, hatchery: true });
    await dailyCmd.execute(ctx, fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() }).asChatInput());
    const rows = rowsFor(ctx, 'u1');
    const def = QUESTS.find((q) => q.id === rows[0].questId)!;
    track(ctx, 'u1', def.stat, rows[0].target);

    const i2 = fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() });
    await dailyCmd.execute(ctx, i2.asChatInput());
    const embed = (i2.replies[0] as EmbedPayload).embeds[0].toJSON();
    const lines = embed.description!.split('\n');
    expect(lines[0]).toBe(`✅ ${def.description}`);
    expect(lines.slice(1).some((l) => l.includes('▱▱▱▱▱') && l.includes('0/'))).toBe(true);
  });

  it('attaches the daily banner asset', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const i = fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() });
    await dailyCmd.execute(ctx, i.asChatInput());
    const files = (i.replies[0] as EmbedPayload).files!;
    expect(files).toHaveLength(1);
    // The banner is seeded on the viewer's Discord id, so this pins the face 'u1' gets.
    // The claim reply further down uses the same seed and lands on the same face.
    expect(files[0].name).toBe('daily-v3.webp');
  });

  it('falls back to placeholder text instead of throwing when every legacy row lacks recoverable terms', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    const dayKey = dayKeyUTC(ctx.now());
    for (let slot = 0; slot < 3; slot++) {
      ctx.db.insert(schema.dailyQuests)
        .values({ userId: 'u1', dayKey, slot, questId: `retired_${slot}`, baseline: 0, target: 10 })
        .run();
    }

    const i = fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() });
    await expect(dailyCmd.execute(ctx, i.asChatInput())).resolves.not.toThrow();
    const embed = (i.replies[0] as EmbedPayload).embeds[0].toJSON();
    expect(embed.description).toBe('No quests today. Check back at UTC midnight.');
  });
});

describe('/daily claim button', () => {
  async function issuedButton(ctx: TestCtx) {
    const board = fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() });
    await dailyCmd.execute(ctx, board.asChatInput());
    const payload = board.replies[0] as PagedPayload;
    return fakeButton({ customId: payload.components[0].toJSON().components[0].custom_id, user: 'u1', ephemeral: true, createdTimestamp: ctx.now() });
  }

  it('rejects a click from another user, ephemeral, with no writes', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    await dailyCmd.execute(ctx, fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() }).asChatInput());

    const btn = fakeButton({ customId: 'daily:claim:u1', user: 'u2' });
    await dailyBtn.execute(ctx, btn.asChatInput() as never);
    expect(replyText(btn.replies[0])).toMatch(/not your/i);
    expect((btn.replies[0] as { flags?: number }).flags).toBeDefined();
    expect(txRows(ctx, 'u1')).toHaveLength(0);
  });

  it('replies "nothing to claim" ephemeral when nothing is complete, with no tx_log rows', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    ctx.config.modules.expeditions = true;
    const btn = await issuedButton(ctx);
    await dailyBtn.execute(ctx, btn.asChatInput() as never);
    expect(replyText(btn.replies[0])).toBe('Nothing to claim — quests reset at UTC midnight.');
    expect((btn.replies[0] as { flags?: number }).flags).toBeDefined();
    expect(txRows(ctx, 'u1')).toHaveLength(0);
  });

  it('pays an itemized ephemeral reply for a completed quest', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    ctx.config.modules.expeditions = true;
    await dailyCmd.execute(ctx, fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() }).asChatInput());
    const rows = rowsFor(ctx, 'u1');
    const def = QUESTS.find((q) => q.id === rows[0].questId)!;
    track(ctx, 'u1', def.stat, rows[0].target);

    const btn = await issuedButton(ctx);
    await dailyBtn.execute(ctx, btn.asChatInput() as never);
    const payload = btn.replies[0] as EmbedPayload;
    expect((payload.flags ?? 0) & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral);
    const embed = payload.embeds[0].toJSON();
    expect(embed.description).toContain(def.description);
    expect(embed.footer?.text).toBe('Best streak: 1 · Chest progress: 1/3 paid quest days.');
    const rewardsField = embed.fields!.find((f) => f.name === 'Rewards')!;
    expect(rewardsField.value).toContain(def.rewards.cash.toLocaleString('en-US'));

    const claimedRow = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.id, rows[0].id)).get()!;
    expect(claimedRow.claimedAt).not.toBeNull();
    // The cash/shards row (foodId null), not a food-reward row — the picked def
    // may or may not also pay food, which would add a second quest:daily row.
    expect(txRows(ctx, 'u1', 'quest:daily').filter((r) => r.foodId === null)).toHaveLength(1);
  });

  it('shows a chest line on the claim that crosses the third paid quest day', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    ctx.config.modules.expeditions = true;
    let lastPayload: EmbedPayload | undefined;
    // Starts at 1*DAY_MS, not 0: lastQuestClaimAt's "never claimed" sentinel is literal 0
    // (NOT NULL DEFAULT 0), which a first claim at real epoch ms 0 would collide with —
    // mirrors the same gotcha documented in tests/daily-claim.test.ts.
    for (let day = 1; day <= 3; day++) {
      ctx.setNow(day * DAY_MS);
      await dailyCmd.execute(ctx, fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() }).asChatInput());
      const rows = rowsFor(ctx, 'u1');
      const def = QUESTS.find((q) => q.id === rows[0].questId)!;
      track(ctx, 'u1', def.stat, rows[0].target);
      const btn = await issuedButton(ctx);
      await dailyBtn.execute(ctx, btn.asChatInput() as never);
      lastPayload = btn.replies[0] as EmbedPayload;
    }
    const chestField = lastPayload!.embeds[0].toJSON().fields!.find((f) => f.name === 'Chest!');
    expect(chestField).toBeTruthy();
    expect(chestField!.value).toContain('3-day chest');
  });

  it('acknowledges an unknown action without replying (deferUpdate)', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const btn = fakeButton({ customId: 'daily:bogus:u1', user: 'u1' });
    await dailyBtn.execute(ctx, btn.asChatInput() as never);
    expect(btn.deferOpts).toHaveLength(1);
    expect(btn.replies).toHaveLength(0);
  });

  it('dresses the claim reply with the daily banner', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    ctx.config.modules.expeditions = true;
    await dailyCmd.execute(ctx, fakeCommand({ name: 'daily', user: 'u1', createdTimestamp: ctx.now() }).asChatInput());
    const rows = rowsFor(ctx, 'u1');
    const def = QUESTS.find((q) => q.id === rows[0].questId)!;
    track(ctx, 'u1', def.stat, rows[0].target);

    const btn = await issuedButton(ctx);
    await dailyBtn.execute(ctx, btn.asChatInput() as never);
    const payload = btn.replies[0] as EmbedPayload;
    expect(payload.files).toHaveLength(1);
    expect(payload.files![0].name).toBe('daily-v3.webp');
  });
});

describe('/achievements', () => {
  it('renders one field per track on page 1 with a progress bar and tier markers, plus a pageRow (12 tracks = 2 pages)', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    track(ctx, 'u1', 'eggs_hatched', 45); // clears bronze(10), short of silver(50)

    const i = fakeCommand({ name: 'achievements', user: 'u1' });
    await achievementsCmd.execute(ctx, i.asChatInput());
    const payload = i.replies[0] as PagedPayload;
    const fields = payload.embeds[0].toJSON().fields!;
    expect(fields).toHaveLength(10);
    expect(fields[0].name).toBe(eggsDef.name);
    // nothing claimed yet => no medal glyphs; bar/fraction track toward the next uncrossed tier (silver, 50)
    expect(fields[0].value).toBe(`▰▰▰▰▱ 45/${eggsDef.tiers[1]}`);

    const pageButtons = payload.components[0].toJSON().components;
    expect(pageButtons[0].custom_id).toBe(`ach:browse:u1:${parkControlKey(ctx, 'u1')}:0`);
    expect(pageButtons[1].custom_id).toBe(`ach:browse:u1:${parkControlKey(ctx, 'u1')}:2`);
    const claimRow = payload.components[1].toJSON().components;
    expect(claimRow[0].custom_id).toBe(`ach:redeem:u1:${parkControlKey(ctx, 'u1')}`);
    expect(payload.files).toHaveLength(1);
    expect(payload.files![0].name).toBe('achievements.webp');
  });

  it('shows claimed tier glyphs and MAXED once the stat has crossed every tier', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    track(ctx, 'u1', 'stages_first_cleared', explorerDef.tiers[3]);
    const claimBtn = fakeButton({ customId: `ach:redeem:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await achBtn.execute(ctx, claimBtn.asChatInput() as never);

    const i = fakeCommand({ name: 'achievements', user: 'u1' });
    await achievementsCmd.execute(ctx, i.asChatInput());
    const fields = (i.replies[0] as EmbedPayload).embeds[0].toJSON().fields!;
    const line = fields.find((f) => f.name === explorerDef.name)!;
    expect(line.value).toBe('🥉🥈🥇🏆 MAXED');
  });
});

describe('lifetime achievement controls', () => {
  async function ready(hatches = 10) {
    const ctx = makeCtx({ nowMs: 1_700_000_000_000 });
    const user = 'keeper';
    getOrCreateUser(ctx, user, 'Keeper');
    if (hatches) track(ctx, user, 'eggs_hatched', hatches);
    const cmd = fakeCommand({ name: 'achievements', user, guild: 'g', createdTimestamp: ctx.now() });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
    const [pages, claims] = (cmd.replies[0] as PagedPayload).components;
    const next = pages.toJSON().components[1].custom_id;
    const id = claims.toJSON().components[0].custom_id;
    const hub = () => hubView(ctx, user).find(s => s.id === 'achievements-claimable')!.control!.customId;
    if (hatches) expect(hub()).toBe(id);
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const hooks = { preDispatch: vi.fn(dailyRouterHooks.preDispatch!), postDispatch: vi.fn(dailyRouterHooks.postDispatch!) };
    const click = async (customId: string, ephemeral = true, actor = user) => {
      const i = fakeButton({ customId, user: actor, guild: 'g', ephemeral, createdTimestamp: ctx.now() });
      await routeInteraction(ctx, testRegistry, i.asInteraction(), hooks);
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      return replyText(i.replies[0]);
    };
    return { ctx, user, next, id, hub, changes, click, hooks };
  }

  it.each(['daily_quests', 'season_progress'])('rolls back the first park when %s cannot open', async table => {
    const ctx = makeCtx({ nowMs: 1_700_000_000_000 });
    const open = async () => {
      const cmd = fakeCommand({ name: 'achievements', user: 'first', guild: 'g', createdTimestamp: ctx.now() });
      await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
      return cmd.replies[0];
    };
    ctx.db.$client.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'fixture'); END;`);
    expect(await open()).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/achievements') });
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.foodInventory).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
    ctx.db.$client.exec('DROP TRIGGER unavailable');
    ctx.setNow(ctx.now() + 1);
    expect(await open()).toMatchObject({ flags: MessageFlags.Ephemeral, embeds: expect.any(Array) });
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(1);
    expect(ctx.db.select().from(schema.foodInventory).all().length).toBeGreaterThan(0);
    expect(rowsFor(ctx, 'first').length).toBeGreaterThan(0);
    expect(seasonView(ctx, 'first')?.index).toBe(seasonIndexFor(ctx.now()));
  });

  it('opens a new day and season on a valid empty claim without paying any reward', async () => {
    const { ctx, user, id, click, hooks } = await ready(0);
    const cash = ctx.db.select().from(schema.users).get()!.cash;
    ctx.setNow(ctx.now() + SEASON_DAYS * DAY_MS);
    expect(rowsFor(ctx, user)).toHaveLength(0);
    expect(await click(id)).toMatch(/nothing to claim/i);
    expect(hooks.preDispatch).toHaveBeenCalledTimes(1);
    expect(hooks.postDispatch).toHaveBeenCalledTimes(1);
    expect(rowsFor(ctx, user).length).toBeGreaterThan(0);
    expect(seasonView(ctx, user)?.index).toBe(seasonIndexFor(ctx.now()));
    expect(ctx.db.select().from(schema.users).get()!.cash).toBe(cash);
    expect(ctx.db.select().from(schema.achievementClaims).all()).toHaveLength(0);
    expect(txRows(ctx, user, 'quest:achievements')).toHaveLength(0);
  });

  it('includes later tiers across midnight and pays nothing twice', async () => {
    const { ctx, user, id, click } = await ready();
    ctx.setNow(ctx.now() + DAY_MS);
    track(ctx, user, 'eggs_hatched', 50);
    const before = ctx.db.select().from(schema.users).get()!.cash;
    await click(id);
    expect(ctx.db.select().from(schema.users).get()!.cash - before).toBe(1750);
    expect(ctx.db.select().from(schema.achievementClaims).all()).toHaveLength(2);
    expect(txRows(ctx, user, 'quest:achievements')).toHaveLength(1);
    expect(await click(id)).toMatch(/nothing to claim/i);
    expect(ctx.db.select().from(schema.users).get()!.cash - before).toBe(1750);
    expect(txRows(ctx, user, 'quest:achievements')).toHaveLength(1);
  });

  it.each(['reset', 'delete'])('expires both entry points and paging on %s, even with identical progress', async action => {
    const { ctx, user, id, next, hub, changes, click } = await ready();
    if (action === 'reset') adminReset(ctx, user);
    else expect(resolveDeletion(ctx, user, beginDeletion(ctx, user)!, true)).toBe('deleted');
    const after = changes();
    expect(await click(id)).toContain('/achievements');
    expect(changes()).toBe(after);
    getOrCreateUser(ctx, user, 'Replacement');
    track(ctx, user, 'eggs_hatched', 10);
    const before = changes();
    for (const stale of [id, next]) expect(await click(stale)).toContain('/achievements');
    expect(changes()).toBe(before);
    expect(hub()).not.toBe(id);
    await click(hub());
    expect(txRows(ctx, user, 'quest:achievements')).toHaveLength(1);
  });

  it('rejects disabled metadata even on an otherwise valid in-range target', async () => {
    const { ctx, user, next, changes, hooks } = await ready();
    const button = fakeButton({ customId: next, user, guild: 'g', ephemeral: true, createdTimestamp: ctx.now() });
    const interaction = button.asInteraction();
    Object.defineProperty(interaction, 'component', { value: { disabled: true } });
    const before = changes();
    await routeInteraction(ctx, testRegistry, interaction, hooks);
    expect(replyText(button.replies[0])).toContain('/achievements');
    expect(changes()).toBe(before);
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
  });

  it('rejects the disabled Next target from the last page before refreshing progress', async () => {
    const { ctx, user, next, click, changes, hooks } = await ready();
    const page = fakeButton({ customId: next, user, guild: 'g', ephemeral: true, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, testRegistry, page.asInteraction(), dailyRouterHooks);
    const last = (page.replies[0] as PagedPayload).components[0].toJSON().components[1];
    expect(last).toMatchObject({ disabled: true });
    ctx.setNow(ctx.now() + DAY_MS);
    const before = changes();
    expect(await click(last.custom_id)).toContain('/achievements');
    expect(changes()).toBe(before);
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
  });

  it('rejects public claims, bystanders, legacy and malformed buttons before any write', async () => {
    const { ctx, id, next, changes, click } = await ready();
    getOrCreateUser(ctx, 'other', 'Other');
    const before = changes();
    for (const stale of ['ach:page:keeper:2', 'ach:claimall:keeper', id + ':1', next + ':1', next + 'x']) {
      expect(await click(stale)).toContain('/achievements');
    }
    expect(await click(id, false)).toContain('/achievements');
    for (const key of [id, next]) expect(await click(key, true, 'other')).toMatch(/not your/i);
    expect(changes()).toBe(before);
  });

  it('rolls back the reward, daily refresh and ledger together on a failed claim', async () => {
    const { ctx, user, id, click } = await ready();
    ctx.setNow(ctx.now() + DAY_MS);
    const before = ctx.db.select().from(schema.users).get();
    ctx.db.$client.exec("CREATE TRIGGER fail_claim BEFORE INSERT ON achievement_claims BEGIN SELECT RAISE(ABORT,'fixture'); END;");
    expect(await click(id)).toContain('/achievements');
    expect(ctx.db.select().from(schema.users).get()).toEqual(before);
    expect(rowsFor(ctx, user)).toHaveLength(0);
    expect(txRows(ctx, user, 'quest:achievements')).toHaveLength(0);
    ctx.db.$client.exec('DROP TRIGGER fail_claim');
    await click(id);
    expect(txRows(ctx, user, 'quest:achievements')).toHaveLength(1);
  });
});

describe('ach:browse button', () => {
  it('rebuilds the requested page for the owner, with attachments cleared', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    await achievementsCmd.execute(ctx, fakeCommand({ name: 'achievements', user: 'u1' }).asChatInput());

    const btn = fakeButton({ customId: `ach:browse:u1:${parkControlKey(ctx, 'u1')}:2`, user: 'u1' });
    await achBtn.execute(ctx, btn.asChatInput() as never);
    const payload = btn.replies[0] as PagedPayload;
    const fields = payload.embeds[0].toJSON().fields!;
    expect(fields).toHaveLength(2);
    expect(fields[0].name).toBe(ACHIEVEMENTS[10].name);
    expect(fields[1].name).toBe(ACHIEVEMENTS[11].name);
    // Matches the /dino list precedent: the page flip re-renders a fresh payload, and the
    // explicit empty attachments array is what sheds page 1's (would-be) banner upload.
    expect(payload.attachments).toEqual([]);
  });

  it('expires an out-of-range page', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    const btn = fakeButton({ customId: `ach:browse:u1:${parkControlKey(ctx, 'u1')}:99`, user: 'u1' });
    await achBtn.execute(ctx, btn.asChatInput() as never);
    expect(replyText(btn.replies[0])).toContain('/achievements');
  });

  it('rejects another user\'s click, ephemeral, with no reply carrying page data', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const btn = fakeButton({ customId: `ach:browse:u1:${parkControlKey(ctx, 'u1')}:2`, user: 'u2' });
    await achBtn.execute(ctx, btn.asChatInput() as never);
    expect(replyText(btn.replies[0])).toMatch(/not your/i);
    expect((btn.replies[0] as { flags?: number }).flags).toBeDefined();
  });
});

describe('ach:redeem button', () => {
  it('rejects another user\'s click, ephemeral, with no writes', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    track(ctx, 'u1', 'stages_first_cleared', explorerDef.tiers[3]);
    const btn = fakeButton({ customId: `ach:redeem:u1:${parkControlKey(ctx, 'u1')}`, user: 'u2' });
    await achBtn.execute(ctx, btn.asChatInput() as never);
    expect(replyText(btn.replies[0])).toMatch(/not your/i);
    expect((btn.replies[0] as { flags?: number }).flags).toBeDefined();
    expect(txRows(ctx, 'u1', 'quest:achievements')).toHaveLength(0);
    expect(ctx.db.select().from(schema.achievementClaims).where(eq(schema.achievementClaims.userId, 'u1')).all()).toHaveLength(0);
  });

  it('replies "Nothing to claim yet." ephemeral when nothing is claimable', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    const btn = fakeButton({ customId: `ach:redeem:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await achBtn.execute(ctx, btn.asChatInput() as never);
    expect(replyText(btn.replies[0])).toBe('Nothing to claim yet.');
    expect((btn.replies[0] as { flags?: number }).flags).toBeDefined();
  });

  it('pays every claimable tier in one transaction and lists them', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    track(ctx, 'u1', 'stages_first_cleared', explorerDef.tiers[3]);
    const btn = fakeButton({ customId: `ach:redeem:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await achBtn.execute(ctx, btn.asChatInput() as never);
    const payload = btn.replies[0] as EmbedPayload;
    expect(payload.flags).toBeDefined();
    const embed = payload.embeds[0].toJSON();
    expect(embed.description).toContain(explorerDef.name);
    for (const name of TIER_NAMES) expect(embed.description).toContain(name);

    const totalCash = TIER_REWARDS.reduce((s, r) => s + r.cash, 0);
    const totalShards = TIER_REWARDS.reduce((s, r) => s + r.shards, 0);
    const rewardsField = embed.fields!.find((f) => f.name === 'Rewards')!;
    expect(rewardsField.value).toContain(`${totalCash.toLocaleString('en-US')} cash`);
    expect(rewardsField.value).toContain(`${totalShards} shards`);

    expect(txRows(ctx, 'u1', 'quest:achievements')).toHaveLength(1);
    expect(ctx.db.select().from(schema.achievementClaims).where(eq(schema.achievementClaims.userId, 'u1')).all()).toHaveLength(4);
  });

  it('acknowledges an unknown ach action without replying (deferUpdate)', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const btn = fakeButton({ customId: 'ach:bogus:u1', user: 'u1' });
    await achBtn.execute(ctx, btn.asChatInput() as never);
    expect(btn.deferOpts).toHaveLength(1);
    expect(btn.replies).toHaveLength(0);
  });

  it('dresses the claim-all reply with the achievements banner', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    track(ctx, 'u1', 'stages_first_cleared', explorerDef.tiers[3]);
    const btn = fakeButton({ customId: `ach:redeem:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await achBtn.execute(ctx, btn.asChatInput() as never);
    const payload = btn.replies[0] as EmbedPayload;
    expect(payload.files).toHaveLength(1);
    expect(payload.files![0].name).toBe('achievements.webp');
  });
});
