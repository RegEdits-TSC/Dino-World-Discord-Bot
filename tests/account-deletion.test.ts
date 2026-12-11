import { describe, expect, it, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import { makeCtx, fakeButton, fakeCommand, replyText } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { ModuleRegistry } from '../src/core/modules.js';
import { ALL_MODULES } from '../src/core/module-list.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { duelRecord } from '../src/modules/duels/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';

const actor = '100000000000000001', partner = '200000000000000002', third = '300000000000000003';
const registry = new ModuleRegistry(ALL_MODULES, { account: false });
const command = () => fakeCommand({ name: 'account', sub: 'delete', user: actor, guild: 'server' });
const empty = { dinoIds: [], eggIds: [], cash: 0, foods: {} };

describe('private account deletion', () => {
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
    offer(partner, actor, 'pending');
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
    ctx.db.insert(schema.leaderboardMembers).values({ userId: actor, guildId: 'guild' }).run();
    ctx.db.insert(schema.dinos).values({ userId: partner, viaTrade: true, speciesId: 'sample', lastFedAt: 0, hatchedAt: 0 }).run();
    const duel = (challengerId: string, defenderId: string, result: 'win' | 'loss' | 'draw', eloDelta: number, createdAt: number) =>
      ctx.db.insert(schema.duels).values({ challengerId, defenderId, mode: 'ghost', result, eloDelta, createdAt }).run();
    duel(actor, partner, 'win', 8, 1);
    duel(partner, actor, 'win', 10, 2);
    duel(actor, partner, 'draw', 2, 3);
    duel(third, partner, 'loss', -9, 4);
    const before = duelRecord(ctx, partner);
    const park = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, partner)).get();
    expect(resolveDeletion(ctx, actor, beginDeletion(ctx, actor)!, true)).toBe('deleted');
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
    for (const table of [schema.tradeCreditPairs, schema.leaderboardMembers, schema.timers, schema.alertsSent]) {
      expect(ctx.db.select().from(table).all()).toEqual([]);
    }
    expect(ctx.db.$client.pragma('foreign_key_check')).toEqual([]);
    expect(getOrCreateUser(ctx, actor, 'New')).toMatchObject({ cash: 500, shards: 0 });
    expect(duelRecord(ctx, actor).recent).toEqual([]);
    resolveDeletion(ctx, partner, beginDeletion(ctx, partner)!, true);
    expect(ctx.db.select().from(schema.personalDuelResults).all().map(r => r.userId)).toEqual([third]);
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
