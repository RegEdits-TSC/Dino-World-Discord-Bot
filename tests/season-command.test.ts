import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import { adminReset } from '../src/modules/admin/service.js';
import { ALL_MODULES } from '../src/core/module-list.js';
import { ModuleRegistry } from '../src/core/modules.js';
import { eq } from 'drizzle-orm';
import { makeCtx, fakeCommand, fakeButton, replyText, testRegistry } from './harness.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, migrateDb, schema } from '../src/core/db/index.js';
import { EconomyService } from '../src/core/economy.js';
import * as parkControls from '../src/modules/park/control-key.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { track } from '../src/core/stats.js';
import { routeInteraction } from '../src/core/router.js';
import { protectPausedHubVisit, rollDailyQuests } from '../src/modules/daily/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { rollSeason, seasonPoints, trackSeasonAction } from '../src/modules/daily/season.js';
import { SEASON_DAYS } from '../src/core/world.js';

const DAY = 86_400_000;
const S1 = 690 * SEASON_DAYS * DAY;   // season 1, day 1 (SEASON_EPOCH is 690)

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx(); ctx.setNow(S1); getOrCreateUser(ctx, 'p', 'P'); });

const run = async (i: ReturnType<typeof fakeCommand>) =>
  testRegistry.findCommand('season')!.execute(ctx, i.asChatInput());

const click = async (customId: string, user: string) => {
  const i = fakeButton({ customId, user });
  await testRegistry.findComponent(customId)!.execute(ctx, i.asInteraction() as never);
  return i;
};

describe('/season', () => {
  it('rolls the season and replies with the hub', async () => {
    const i = fakeCommand({ name: 'season', user: 'p' });
    await run(i);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(1);
    expect(JSON.stringify(i.replies[0])).toContain('Season 1');
  });
});

describe('season access before a saved Hub visit', () => {
  const visit = S1 + DAY;
  const seasons = () => ctx.db.select().from(schema.seasonProgress).all().map(r => r.seasonIndex).sort((a, b) => a - b);
  const open = async (user = 'p') => {
    const i = fakeCommand({ name: 'season', user, guild: 'g', createdTimestamp: ctx.now() });
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    expect(i.replies).toHaveLength(1);
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    return i.replies[0];
  };
  const saveVisit = () => {
    ctx.setNow(visit);
    ctx.config.modules.daily = false;
    protectPausedHubVisit(ctx, 'p', visit);
    ctx.config.modules.daily = true;
    ctx.setNow(visit - 1);
  };

  beforeEach(() => {
    Object.assign(ctx.config.modules, { daily: true, hub: true });
    ctx.setNow(S1 - 1);
    rollSeason(ctx, 'p');
    ctx.setNow(S1);
  });

  it.each([false, true])('waits for the visit date with an earlier empty draw = %s', async empty => {
    if (empty) rollDailyQuests(ctx, 'p');
    saveVisit();
    const dates = ctx.db.select().from(schema.dailyQuests).all();
    expect(dates.map(r => r.slot).sort((a, b) => a - b)).toEqual(empty ? [-2, -1] : [-2]);
    const reply = await open();
    expect(seasons()).toEqual([689]);
    expect(replyText(reply)).toContain('clock');
    expect(replyText(reply)).toContain('/season');
    expect(ctx.db.select().from(schema.dailyQuests).all()).toEqual(dates);
    ctx.setNow(visit);
    expect(JSON.stringify(await open())).toContain('Season 1');
    expect(seasons()).toEqual([689, 690]);
    expect(ctx.db.select().from(schema.seasonProgress).where(eq(schema.seasonProgress.seasonIndex, 690)).get()?.createdAt).toBe(visit);
  });

  it.each([false, true])('skips a replacement park after a delayed reply, clock behind = %s', async behind => {
    if (behind) saveVisit();
    const command = fakeCommand({ name: 'season', user: 'p', guild: 'g', createdTimestamp: ctx.now() });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const reply = vi.fn(() => pending);
    Object.assign(command.asInteraction(), { reply });
    const sent = routeInteraction(ctx, testRegistry, command.asInteraction(), dailyRouterHooks);
    expect(reply).toHaveBeenCalledOnce();
    adminReset(ctx, 'p');
    finish();
    await sent;
    expect(seasons()).toEqual([]);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  });

  it.each(['validation', 'reply'])('cannot prepare a replacement park when Claim races a reset at %s', async stage => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-season-reset-'));
    const db = createDb(join(dir, 'fixture.db'));
    const second = createDb(join(dir, 'fixture.db'));
    try {
      migrateDb(db);
      second.$client.pragma('busy_timeout = 0');
      const game = { ...ctx, db, economy: new EconomyService(db) };
      const other = { ...ctx, db: second, economy: new EconomyService(second) };
      getOrCreateUser(game, 'p', 'P');
      rollSeason(game, 'p');
      track(game, 'p', 'expeditions_claimed', 10);
      const key = parkControlKey(game, 'p');
      const press = fakeButton({ customId: `season:claim:p:690:${key}`, user: 'p', guild: 'g',
        ephemeral: true, createdTimestamp: game.now() });
      const reset = vi.fn(() => adminReset(other, 'p'));
      if (stage === 'validation') {
        vi.spyOn(parkControls, 'parkControlKey').mockImplementationOnce(() => {
          reset();
          return key;
        });
      } else {
        Object.assign(press.asInteraction(), { reply: async () => { reset(); } });
      }
      await routeInteraction(game, testRegistry, press.asInteraction(), dailyRouterHooks);
      expect(reset).toHaveBeenCalledOnce();
      expect(parkControlKey(game, 'p')).not.toBe(key);
      expect(db.select().from(schema.seasonProgress).all()).toEqual([]);
      expect(db.select().from(schema.dailyQuests).all()).toEqual([]);
      expect(db.select().from(schema.seasonClaims).all()).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      second.$client.close();
      db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets an existing season pay an earned reward once while the visit date is ahead', async () => {
    rollSeason(ctx, 'p');
    track(ctx, 'p', 'expeditions_claimed', 10);
    saveVisit();
    const card = await open();
    const id = JSON.stringify(card).match(/season:claim:[^"]+/)?.[0];
    expect(id).toBeDefined();
    const wallet = () => ctx.db.select().from(schema.users).get()!.cash;
    const before = wallet();
    for (let n = 0; n < 2; n++) {
      const press = fakeButton({ customId: id!, user: 'p', guild: 'g', ephemeral: true, createdTimestamp: ctx.now() });
      await routeInteraction(ctx, testRegistry, press.asInteraction(), dailyRouterHooks);
      expect(press.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    }
    expect(wallet()).toBe(before + 3000);
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(1);
    expect(seasons()).toEqual([689, 690]);
  });

  it('does not let a claim card start a missing season or block another park', async () => {
    saveVisit();
    const press = fakeButton({ customId: `season:claim:p:690:${parkControlKey(ctx, 'p')}`,
      ephemeral: true, user: 'p', guild: 'g', createdTimestamp: ctx.now() });
    await routeInteraction(ctx, testRegistry, press.asInteraction(), dailyRouterHooks);
    expect(press.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(replyText(press.replies[0])).toContain('/season');
    expect(seasons()).toEqual([689]);
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(0);
    expect(JSON.stringify(await open('other'))).toContain('Season 1');
    expect(ctx.db.select().from(schema.seasonProgress).where(eq(schema.seasonProgress.userId, 'p')).all()).toHaveLength(1);
  });
});

describe('paused Daily season claims', () => {
  const registry = () => new ModuleRegistry(ALL_MODULES, ctx.config.modules);
  const button = async (id: string, user = 'p', ephemeral = true) => {
    const i = fakeButton({ customId: id, user, ephemeral, guild: 'test' });
    await routeInteraction(ctx, registry(), i.asInteraction());
    return i;
  };
  async function card() {
    const i = fakeCommand({ name: 'hub', user: 'p' });
    await routeInteraction(ctx, registry(), i.asInteraction());
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    const id = JSON.stringify(i.replies[0]).match(/hubseason:[^"]+/)?.[0];
    expect(id).toBeDefined();
    return id!;
  }
  beforeEach(() => {
    Object.assign(ctx.config.modules, { daily: true, hub: true });
    rollSeason(ctx, 'p');
    track(ctx, 'p', 'expeditions_claimed', 10);
    ctx.config.modules.daily = false;
  });

  it('pays privately once up to the last millisecond without enabling other Daily actions', async () => {
    ctx.setNow(S1 + SEASON_DAYS * DAY - 1);
    const id = await card();
    const wallet = () => ctx.db.select().from(schema.users).get()!.cash;
    const before = wallet();
    const blocked = await button(id, 'other');
    expect(blocked.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    await button(id, 'p', false);
    expect(wallet()).toBe(before);
    const paid = await button(id);
    expect(paid.deferOpts).toEqual([{ kind: 'reply', flags: MessageFlags.Ephemeral }]);
    expect(JSON.stringify(paid.replies)).toContain('Claimed 1 reward');
    expect(wallet()).toBe(before + 3000);
    expect(JSON.stringify((await button(id)).replies)).toContain('no season rewards');
    expect(wallet()).toBe(before + 3000);
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(1);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    expect(registry().findCommand('season')).toBeUndefined();
  });

  it('preserves earned rungs while further gameplay only advances lifetime stats during the pause', async () => {
    const id = await card();
    trackSeasonAction(ctx, 'p', 'expeditions_claimed', 40, 'explore');
    expect(seasonPoints(ctx, 'p')).toBe(50);
    expect(ctx.db.select().from(schema.userStats).where(eq(schema.userStats.stat, 'expeditions_claimed')).get()?.value).toBe(50);
    expect(JSON.stringify((await button(id)).replies)).toContain('Claimed 1 reward');
    ctx.config.modules.daily = true;
    trackSeasonAction(ctx, 'p', 'expeditions_claimed', 1, 'explore');
    expect(seasonPoints(ctx, 'p')).toBe(55);
  });

  it('keeps paused activity past rollover out of the previous season after a clock correction', async () => {
    ctx.db.update(schema.userStats).set({ value: 9 }).where(eq(schema.userStats.stat, 'expeditions_claimed')).run();
    ctx.setNow(S1 + SEASON_DAYS * DAY);
    trackSeasonAction(ctx, 'p', 'expeditions_claimed', 1);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(1);
    ctx.setNow(S1 + SEASON_DAYS * DAY - 1);
    expect(seasonPoints(ctx, 'p')).toBe(45);
    expect(ctx.db.select().from(schema.userStats).where(eq(schema.userStats.stat, 'expeditions_claimed')).get()?.value).toBe(10);
    const id = `hubseason:p:690:${parkControlKey(ctx, 'p')}`;
    expect(JSON.stringify((await button(id)).replies)).toContain('no season rewards');
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(0);
  });

  it('preserves legacy points when upgrading a park during an existing pause', async () => {
    // Older builds recorded paused expeditions only in lifetime totals, with no action dates.
    track(ctx, 'p', 'expeditions_claimed', 20);
    expect(seasonPoints(ctx, 'p')).toBe(150);
    trackSeasonAction(ctx, 'p', 'expeditions_claimed', 20);
    expect(seasonPoints(ctx, 'p')).toBe(150);
    await button(await card());
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(2);
  });

  it('expires at rollover and does not open another season', async () => {
    const id = await card();
    ctx.setNow(S1 + SEASON_DAYS * DAY);
    await button(id);
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(1);
  });

  it('validates the season inside the payout after waiting for Discord', async () => {
    const id = await card();
    const i = fakeButton({ customId: id, user: 'p', ephemeral: true });
    const interaction = i.asInteraction();
    if (!interaction.isButton()) throw new Error('expected button');
    const defer = interaction.deferReply.bind(interaction);
    vi.spyOn(interaction, 'deferReply').mockImplementationOnce(async options => {
      const reply = await defer(options);
      ctx.setNow(S1 + SEASON_DAYS * DAY);
      return reply;
    });
    await routeInteraction(ctx, registry(), interaction);
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(0);
    expect(JSON.stringify(i.replies)).toContain('expired');
  });

  it('confirms a committed payout if the private receipt cannot be edited', async () => {
    const id = await card();
    const i = fakeButton({ customId: id, user: 'p', ephemeral: true });
    const interaction = i.asInteraction();
    if (!interaction.isButton()) throw new Error('expected button');
    vi.spyOn(interaction, 'editReply').mockRejectedValueOnce(new Error('synthetic receipt failure'));
    await routeInteraction(ctx, registry(), interaction);
    expect(i.replyKinds).toEqual(['followUp']);
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('credited') });
    await button(id);
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(1);
  });

  it('checks the current park and current module flags on saved cards', async () => {
    const id = await card();
    ctx.config.modules.hub = false;
    expect(JSON.stringify((await button(id)).replies)).toContain('paused');
    ctx.config.modules.hub = true; ctx.config.modules.daily = true;
    expect(JSON.stringify((await button(id)).replies)).toContain('/season');
    ctx.config.modules.daily = false;
    adminReset(ctx, 'p');
    rollSeason(ctx, 'p'); track(ctx, 'p', 'expeditions_claimed', 10);
    await button(id);
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(0);
  });
});

describe('season:claim', () => {
  it('refuses a click from someone who is not the owner', async () => {
    rollSeason(ctx, 'p');
    const i = await click('season:claim:p:690', 'intruder');
    expect(replyText(i.replies[0])).toContain('Not your season');
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(0);
  });

  // The stale-button guard. An open card from last season must not pay this season.
  it('refuses a stale season index', async () => {
    rollSeason(ctx, 'p');
    track(ctx, 'p', 'expeditions_claimed', 10);
    const i = await click('season:claim:p:689', 'p');
    expect(replyText(i.replies[0])).toContain('season has ended');
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(0);
  });

  it('explains a card from a later season after a clock correction', async () => {
    const i = fakeButton({ customId: `season:claim:p:691:${parkControlKey(ctx, 'p')}`, user: 'p' });
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'p')).get()?.displayName).toBe('P');
    expect(replyText(i.replies[0])).toContain('clock is earlier');
    expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
  });

  it('refuses a non-integer season segment', async () => {
    rollSeason(ctx, 'p');
    for (const bad of ['abc', '689.5', '']) {
      const i = await click(`season:claim:p:${bad}`, 'p');
      expect(replyText(i.replies[0]), bad).toContain('season has ended');
    }
    expect(ctx.db.select().from(schema.seasonClaims).all()).toHaveLength(0);
  });

  it('pays the unlocked rungs on a valid click', async () => {
    rollSeason(ctx, 'p');
    track(ctx, 'p', 'expeditions_claimed', 10);   // 50 = rung 1
    const before = ctx.db.select().from(schema.users)
      .where(eq(schema.users.discordId, 'p')).get()!.cash;
    await click(`season:claim:p:690:${parkControlKey(ctx, 'p')}`, 'p');
    expect(ctx.db.select().from(schema.users)
      .where(eq(schema.users.discordId, 'p')).get()!.cash).toBe(before + 3_000);
  });

  it('says so when nothing is claimable', async () => {
    rollSeason(ctx, 'p');
    const i = await click(`season:claim:p:690:${parkControlKey(ctx, 'p')}`, 'p');
    expect(replyText(i.replies[0])).toContain('Nothing to claim');
  });

  it('absorbs an unknown action rather than erroring', async () => {
    rollSeason(ctx, 'p');
    const i = await click('season:bogus:p:690', 'p');
    expect(i.replies).toHaveLength(0);
  });
});
