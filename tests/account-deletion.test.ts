import { describe, expect, it, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import { makeCtx, fakeButton, fakeCommand, replyText } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { ModuleRegistry } from '../src/core/modules.js';
import { ALL_MODULES } from '../src/core/module-list.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { TRADE_DAILY_CAP, TRADE_MIN_RATING, TRADE_EXPIRY_MS } from '../src/data/trade.js';
import { createTrade } from '../src/modules/trading/service.js';
import { locksFor } from '../src/core/locks.js';
import { logger } from '../src/core/logger.js';
import { clientSender, deliverNotification, eggHatchHandler, breedingReadyHandler, expeditionReturnHandler, type Sender } from '../src/core/notify.js';
import { duelsModule } from '../src/modules/duels/index.js';
import { duelRecord } from '../src/modules/duels/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';

const actor = '100000000000000001', partner = '200000000000000002', third = '300000000000000003';
const registry = new ModuleRegistry(ALL_MODULES, { account: false });
const command = () => fakeCommand({ name: 'account', sub: 'delete', user: actor, guild: 'server' });
const empty = { dinoIds: [], eggIds: [], cash: 0, foods: {} };

describe('private account deletion', () => {
  it('erases the owner’s batch history and preserves another park’s numeric food receipt', () => {
    const ctx = makeCtx();
    try {
      for (const user of ['5', 'another']) {
        getOrCreateUser(ctx, user, user);
        ctx.economy.chargeFeedBatch(user, { stored: 0, housed: 1, foods: { ferns: 5 } }, ctx.now());
      }
      const before = ctx.db.select().from(schema.txLog).where(eq(schema.txLog.userId, 'another')).all();
      const token = beginDeletion(ctx, '5')!;
      resolveDeletion(ctx, '5', token, true);
      expect(ctx.db.select().from(schema.txLog).where(eq(schema.txLog.userId, '5')).all()).toEqual([]);
      expect(ctx.db.select().from(schema.txLog).where(eq(schema.txLog.userId, 'another')).all()).toEqual(before);
    } finally { ctx.db.$client.close(); }
  });
  it('erases paid quest dates for the deleted park and preserves the other park’s date', () => {
    const ctx = makeCtx();
    try {
      for (const userId of [actor, partner]) {
        getOrCreateUser(ctx, userId, userId);
        ctx.db.insert(schema.questChestDates).values({ userId, dayKey: '2026-01-01' }).run();
      }
      expect(resolveDeletion(ctx, actor, beginDeletion(ctx, actor)!, true)).toBe('deleted');
      expect(ctx.db.select().from(schema.questChestDates).all()).toEqual([{ userId: partner, dayKey: '2026-01-01' }]);
    } finally { ctx.db.$client.close(); }
  });
  it('opens privately with gameplay disabled, binds the second step to its actor and never rolls quests', async () => {
    const ctx = makeCtx();
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    const open = command();
    await routeInteraction(ctx, registry, open.asInteraction(), hooks);
    expect(replyText(open.replies[0])).toMatch(/no active game data/);
    expect(ctx.db.select().from(schema.accountDeletionRequests).all()).toHaveLength(0);
    getOrCreateUser(ctx, actor, 'Tester');
    const review = command();
    await routeInteraction(ctx, registry, review.asInteraction(), hooks);
    expect(review.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    const row = (review.replies[0] as { components: { toJSON(): { components: { custom_id: string }[] } }[] }).components[0]!.toJSON();
    const id = row.components[1]!.custom_id;
    const click = async (user: string, componentIds = [id]) => {
      const b = fakeButton({ customId: id, user, componentIds });
      await routeInteraction(ctx, registry, b.asInteraction(), hooks);
      return b;
    };
    expect(replyText((await click(partner)).replies[0])).toMatch(/no longer available/);
    await click(actor, []);
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(1);
    expect(replyText((await click(actor)).replies[0])).toMatch(/has been deleted/);
    expect(replyText((await click(actor)).replies[0])).toMatch(/no longer available/);
    expect(ctx.db.select().from(schema.users).all()).toEqual([]);
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
  });

  it('cancels, expires and invalidates replaced requests, including after same-instant recreation', () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, actor, 'Original');
    const one = beginDeletion(ctx, actor)!;
    const two = beginDeletion(ctx, actor)!;
    expect(resolveDeletion(ctx, actor, one, true)).toBe('expired');
    expect(resolveDeletion(ctx, actor, two, false)).toBe('cancelled');
    expect(resolveDeletion(ctx, actor, two, true)).toBe('expired');
    const three = beginDeletion(ctx, actor)!;
    ctx.setNow(300_000);
    expect(resolveDeletion(ctx, actor, three, true)).toBe('expired');
    const last = beginDeletion(ctx, actor)!;
    expect(resolveDeletion(ctx, actor, last, true)).toBe('deleted');
    getOrCreateUser(ctx, actor, 'Returned');
    expect(resolveDeletion(ctx, actor, last, true)).toBe('expired');
    expect(ctx.db.select().from(schema.users).get()?.displayName).toBe('Returned');
  });

  it('can remove legacy presence alone and protects a park opened after that request', () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.userGuilds).values({ userId: actor, guildId: 'g', lastSeenAt: 4 }).run();
    const token = beginDeletion(ctx, actor)!;
    getOrCreateUser(ctx, actor, 'New');
    expect(resolveDeletion(ctx, actor, token, true)).toBe('expired');
    ctx.db.insert(schema.userGuilds).values({ userId: third, guildId: 'g', lastSeenAt: 5 }).run();
    expect(resolveDeletion(ctx, third, beginDeletion(ctx, third)!, true)).toBe('deleted');
    expect(ctx.db.select().from(schema.userGuilds).all().map(x => x.userId)).toEqual([actor]);
  });

  it('keeps partner assets, signed receipts, reversal links and personal results, releasing pending trades and daily limits', () => {
    const ctx = makeCtx();
    for (const id of [actor, partner, third]) getOrCreateUser(ctx, id, id);
    const offer = (fromUser: string, toUser: string, status: 'pending' | 'accepted') =>
      ctx.db.insert(schema.trades).values({ fromUser, toUser, offer: { ...empty, cash: 15 },
        request: empty, status, createdAt: 0 }).returning().get();
    const shared = offer(actor, partner, 'accepted');
    const pending = offer(partner, actor, 'pending');
    const unrelated = offer(third, partner, 'accepted');
    const reason = 'trade:' + shared.id;
    ctx.economy.apply(actor, { cash: -15 }, reason, 1);
    ctx.economy.apply(partner, { cash: 15, foods: { ferns: 2 } }, reason, 1);
    const receipt = ctx.db.select().from(schema.txLog).where(eq(schema.txLog.userId, partner)).all()[0]!;
    ctx.economy.reverse(receipt.id, 2, 'Deal involving ' + actor);
    ctx.economy.apply(partner, { cash: 7 }, 'trade:' + unrelated.id, 3);
    ctx.db.insert(schema.tradeCreditPairs).values({ day: 0, firstUser: actor, secondUser: partner }).run();
    ctx.db.insert(schema.timers).values({ kind: 'example', userId: actor, refId: 4, firesAt: 8 }).run();
    ctx.db.insert(schema.alertsSent).values({ userId: actor, kind: 'trade', refId: 0, tier: '', firedForMs: 0, sentAt: 0 }).run();
    ctx.db.insert(schema.parkTourShares).values({ userId: actor, guildId: 'guild', grantId: 'consent' }).run();
    ctx.db.insert(schema.leaderboardMembers).values({ userId: actor, guildId: 'guild' }).run();
    const animal = ctx.db.insert(schema.dinos).values({ userId: partner, viaTrade: true, speciesId: 'sample', lastFedAt: 0, hatchedAt: 0 }).returning().get();
    ctx.db.update(schema.trades).set({ offer: { ...empty, dinoIds: [animal.id] } }).where(eq(schema.trades.id, pending.id)).run();
    expect(locksFor(ctx, partner).dinos.has(animal.id)).toBe(true);
    const duel = (challengerId: string, defenderId: string, result: 'win' | 'loss' | 'draw', eloDelta: number, createdAt: number) =>
      ctx.db.insert(schema.duels).values({ challengerId, defenderId, mode: 'ghost', result, eloDelta, createdAt }).run();
    duel(actor, partner, 'win', 8, 1);
    duel(partner, actor, 'win', 10, 2);
    duel(actor, partner, 'draw', 2, 3);
    duel(third, partner, 'loss', -9, 4);
    const before = duelRecord(ctx, partner);
    const park = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, partner)).get();
    expect(resolveDeletion(ctx, actor, beginDeletion(ctx, actor)!, true)).toBe('deleted');
    expect(locksFor(ctx, partner).dinos.has(animal.id)).toBe(false);
    const after = duelRecord(ctx, partner);
    expect(after).toEqual({ ...before, recent: before.recent.map(r => r.opponentId === actor
      ? { ...r, opponentId: null, opponentName: 'Former player' } : r) });
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, partner)).get()).toEqual(park);
    expect(ctx.db.select().from(schema.dinos).get()?.userId).toBe(partner);
    expect(ctx.db.select().from(schema.trades).all()).toEqual([unrelated]);
    const ledger = ctx.db.select().from(schema.txLog).all();
    expect(ledger.map(r => [r.userId, r.reason, r.cashDelta, r.foodDelta, r.note])).toEqual([
      [partner, 'trade', 15, 0, null], [partner, 'trade', 0, 2, null], [partner, 'reverse', -15, 0, null],
      [partner, 'trade:' + unrelated.id, 7, 0, null],
    ]);
    expect(ledger[2]?.reversesId).toBe(receipt.id);
    for (const table of [schema.tradeCreditPairs, schema.leaderboardMembers, schema.parkTourShares, schema.timers, schema.alertsSent]) {
      expect(ctx.db.select().from(table).all()).toEqual([]);
    }
    expect(ctx.db.$client.pragma('foreign_key_check')).toEqual([]);
    expect(getOrCreateUser(ctx, actor, 'New')).toMatchObject({ cash: 500, shards: 0 });
    expect(duelRecord(ctx, actor).recent).toEqual([]);
    resolveDeletion(ctx, partner, beginDeletion(ctx, partner)!, true);
    expect(ctx.db.select().from(schema.personalDuelResults).all().map(r => r.userId)).toEqual([third]);
  });

  it('preserves only the surviving sender’s usage until the original offer deadline', () => {
    const ctx = makeCtx();
    for (const id of [actor, partner, third]) getOrCreateUser(ctx, id, id);
    ctx.db.update(schema.users).set({ parkRating: TRADE_MIN_RATING }).run();
    const offer = () => createTrade(ctx, partner, third, { ...empty, cash: 1 }, empty);
    for (let i = 0; i < TRADE_DAILY_CAP; i++) createTrade(ctx, partner, actor, { ...empty, cash: 1 }, empty);
    expect(resolveDeletion(ctx, actor, beginDeletion(ctx, actor)!, true)).toBe('deleted');
    expect(offer).toThrow(/per day/);
    expect(ctx.db.select().from(schema.personalOfferUsage).all()).toEqual([{ userId: partner, offeredAt: 0, quantity: TRADE_DAILY_CAP }]);
    ctx.setNow(TRADE_EXPIRY_MS);
    expect(offer).not.toThrow();
  });

  it('requires an acknowledged click and keeps tokens and SDK payloads out of error logs', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, actor, 'Synthetic');
    const token = beginDeletion(ctx, actor)!;
    const click = fakeButton({ customId: 'account:delete:' + token, user: actor }).asInteraction();
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      if (!click.isButton()) throw Error('button expected');
      vi.spyOn(click, 'deferUpdate').mockRejectedValue(Object.assign(new Error('private callback URL'),
        { requestBody: { marker: token, actor } }));
      await routeInteraction(ctx, registry, click);
      expect(log).toHaveBeenCalled();
      const output = JSON.stringify(log.mock.calls);
      for (const secret of [token, actor, 'private callback URL']) expect(output).not.toContain(secret);
      expect(resolveDeletion(ctx, actor, token, false)).toBe('cancelled');
    } finally { log.mockRestore(); }
  });

  it('rejects an old live duel after either park is reopened at the same instant', async () => {
    for (const departing of [actor, partner]) {
      const ctx = makeCtx();
      const openPark = (id: string) => {
        getOrCreateUser(ctx, id, id);
        ctx.db.insert(schema.dinos).values({ userId: id, speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0 }).run();
      };
      openPark(actor); openPark(partner);
      const duel = fakeCommand({ name: 'duel', sub: 'challenge', user: actor, options: { opponent: partner } });
      await duelsModule.commands[0]!.execute(ctx, duel.asChatInput());
      const card = duel.replies[0] as { components: { toJSON(): { components: { custom_id: string }[] } }[] };
      const id = card.components[0]!.toJSON().components[0]!.custom_id;
      resolveDeletion(ctx, departing, beginDeletion(ctx, departing)!, true);
      openPark(departing);
      const button = fakeButton({ customId: id, user: partner }).asInteraction();
      if (!button.isButton()) throw Error('button expected');
      await duelsModule.components[0]!.execute(ctx, button);
      expect(ctx.db.select().from(schema.duels).all()).toEqual([]);
    }
  });

  it('withdraws a notification while Discord opens the DM, even after the player returns', async () => {
    const ctx = makeCtx();
    const park = getOrCreateUser(ctx, actor, actor);
    const maySend = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, actor)).get()?.parkInstance === park.parkInstance;
    const send = vi.fn();
    const client = { users: { createDM: async () => {
      resolveDeletion(ctx, actor, beginDeletion(ctx, actor)!, true);
      getOrCreateUser(ctx, actor, actor);
      return { send };
    } } };
    await deliverNotification(clientSender(client as never), ctx, actor, null, 'synthetic', maySend);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['egg', 'breeding', 'expedition'] as const)('drops a queued %s reminder during Discord setup', async kind => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, actor, actor);
    const send = vi.fn();
    let opened = false;
    const sender: Sender = { channelSend: async () => {}, dmSend: async (_id, _message, maySend) => {
      opened = true;
      resolveDeletion(ctx, actor, beginDeletion(ctx, actor)!, true);
      getOrCreateUser(ctx, actor, 'Returning');
      if (!maySend || maySend()) send();
    } };
    const row = kind === 'egg' ? ctx.db.insert(schema.eggs).values({
      userId: actor, rarity: 'common', source: 'shop', obtainedAt: 0, incubationStartedAt: 0, hatchesAt: 0,
    }).returning().get() : kind === 'breeding' ? ctx.db.insert(schema.breedings).values({
      userId: actor, parentA: 1, parentB: 2, rarity: 'common', startedAt: 0, readyAt: 0,
    }).returning().get() : ctx.db.insert(schema.expeditions).values({
      userId: actor, siteId: 'coastal_dig', departedAt: 0, returnsAt: 0,
    }).returning().get();
    const handler = { egg: eggHatchHandler, breeding: breedingReadyHandler, expedition: expeditionReturnHandler }[kind];
    await handler(sender, ctx)({ userId: actor, refId: row.id, originGuildId: null });
    expect(opened).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('rolls back every change and keeps the confirmation usable if a late write fails', () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, actor, 'Original');
    const token = beginDeletion(ctx, actor)!;
    ctx.db.$client.exec("CREATE TEMP TRIGGER stop_delete BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'simulated'); END");
    expect(() => resolveDeletion(ctx, actor, token, true)).toThrow('simulated');
    expect(ctx.db.select().from(schema.foodInventory).all().length).toBeGreaterThan(0);
    ctx.db.$client.exec('DROP TRIGGER temp.stop_delete');
    expect(resolveDeletion(ctx, actor, token, true)).toBe('deleted');
  });
});
