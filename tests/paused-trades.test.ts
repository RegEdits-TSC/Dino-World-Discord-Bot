import { seedTradeParks } from './trade-park.js';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { MessageFlags } from 'discord.js';
import { fakeButton, fakeCommand, makeCtx } from './harness.js';
import { logger } from '../src/core/logger.js';
import { routeInteraction } from '../src/core/router.js';
import { ModuleRegistry } from '../src/core/modules.js';
import { ALL_MODULES } from '../src/core/module-list.js';
import { schema } from '../src/core/db/index.js';
import { locksFor } from '../src/core/locks.js';
import { TRADE_EXPIRY_MS } from '../src/data/trade.js';
import { createTrade } from '../src/modules/trading/service.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { adminReset } from '../src/modules/admin/service.js';

let ctx: ReturnType<typeof makeCtx>;
const empty = { cash: 0, foods: {}, dinoIds: [], eggIds: [] };
const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn(async () => {}) };
const registry = () => new ModuleRegistry(ALL_MODULES, ctx.config.modules);
function seed(from = 'alice', to = 'bob') {
  const d = ctx.db.insert(schema.dinos).values({ userId: from, speciesId: 'triceratops',
    hunger: 100, lastFedAt: ctx.now(), hatchedAt: ctx.now() }).returning().get();
  const trade = createTrade(ctx, from, to, { ...empty, dinoIds: [d.id] }, empty);
  return { trade, dino: d.id };
}
const status = (id: number) => ctx.db.select().from(schema.trades).where(eq(schema.trades.id, id)).get();
async function click(id: string, user: string, ephemeral = true) {
  const i = fakeButton({ customId: id, user, guild: 'guild', ephemeral });
  await routeInteraction(ctx, registry(), i.asInteraction(), hooks);
  return i;
}
function readId(payload: unknown, action: string, target?: number) {
  const ids = JSON.stringify(payload).match(/hubtrade:[^"]+/g) ?? [];
  const id = ids.find(v => v.split(':')[1] === action && (target === undefined || Number(v.split(':')[4]) === target));
  expect(id).toBeDefined();
  return id!;
}
async function open(owner: string) {
  const hub = fakeCommand({ name: 'hub', user: owner });
  await routeInteraction(ctx, registry(), hub.asInteraction());
  expect(hub.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  const manage = readId(hub.replies[0], 'list');
  return (await click(manage, owner)).replies[0];
}
beforeEach(() => {
  vi.clearAllMocks();
  ctx = makeCtx({ nowMs: 1_000_000 });
  Object.assign(ctx.config.modules, { hub: true, trading: false });
  for (const id of ['alice', 'bob', 'other']) getOrCreateUser(ctx, id, id);
  seedTradeParks(ctx);
});

describe('closing trades during a pause', () => {
  it('keeps Back to Hub on the original park, including after an offer is closed', async () => {
    seed();
    const page = await open('alice');
    const closed = await click(readId(page, 'cancel'), 'alice');
    const back = (payload: unknown) => JSON.stringify(payload).match(/hub:refresh:[^"]+/)![0];
    const id = back(page);
    expect(back(closed.replies[0])).toBe(id);
    expect((await click(id, 'alice')).replyKinds).toEqual(['update']);
    adminReset(ctx, 'alice');
    const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = writes();
    const stale = await click(id, 'alice');
    expect(writes()).toBe(before);
    expect(stale.replyKinds).toEqual(['reply']);
    expect(stale.replies[0]).toMatchObject({ content: expect.stringContaining('/hub'), flags: MessageFlags.Ephemeral });
  });

  it.each([['alice', 'cancel', 'cancelled'], ['bob', 'decline', 'declined']])(
    '%s can %s only the selected offer, once', async (owner, action, outcome) => {
      const { trade, dino } = seed();
      const other = seed();
      const senderCard = await open('alice'), recipientCard = await open('bob');
      const cancel = readId(senderCard, 'cancel', trade.id), decline = readId(recipientCard, 'decline', trade.id);
      expect(locksFor(ctx, 'alice').dinos.has(dino)).toBe(true);
      const chosen = action === 'cancel' ? cancel : decline;
      const closed = await click(chosen, owner);
      expect(closed.replyKinds).toEqual(['editReply']);
      expect(closed.replies[0]).toMatchObject({ content: `Offer #${trade.id} ${outcome}.` });
      ctx.setNow(ctx.now() + 1);
      expect((await click(cancel, 'alice')).replies[0]).toMatchObject({ content: expect.stringContaining('no longer') });
      expect((await click(decline, 'bob')).replies[0]).toMatchObject({ content: expect.stringContaining('no longer') });
      expect(status(trade.id)).toMatchObject({ status: outcome, resolvedAt: ctx.now() - 1 });
      expect(locksFor(ctx, 'alice').dinos.has(dino)).toBe(false);
      expect(locksFor(ctx, 'alice').dinos.has(other.dino)).toBe(true);
      expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, dino)).get()?.userId).toBe('alice');
      expect(ctx.notifications).toHaveLength(0);
      expect(hooks.preDispatch).not.toHaveBeenCalled();
      expect(hooks.postDispatch).not.toHaveBeenCalled();
    });

  it('privately confirms the committed close if Discord fails to update the card', async () => {
    const { trade, dino } = seed();
    const close = readId(await open('bob'), 'decline');
    const i = fakeButton({ customId: close, user: 'bob', ephemeral: true });
    const interaction = i.asInteraction();
    if (!interaction.isButton()) throw new Error('Expected a button');
    const ack = vi.spyOn(interaction, 'deferUpdate');
    const transaction = vi.spyOn(ctx.db, 'transaction');
    vi.spyOn(interaction, 'editReply').mockRejectedValueOnce(new Error('synthetic private offer details'));
    const log = vi.spyOn(logger, 'error');
    try {
      await routeInteraction(ctx, registry(), interaction, hooks);
      expect(ack.mock.invocationCallOrder[0]).toBeLessThan(transaction.mock.invocationCallOrder[0]!);
      expect(i.replyKinds).toEqual(['followUp']);
      expect(log).toHaveBeenCalledWith({ operation: 'trade.paused', stage: 'confirmation' }, 'interaction handling failed');
    } finally { log.mockRestore(); transaction.mockRestore(); }
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral,
      content: 'Your offer was closed. Reopen /hub to check your remaining offers.' });
    expect(status(trade.id)?.status).toBe('declined');
    expect(locksFor(ctx, 'alice').dinos.has(dino)).toBe(false);
  });

  it('leaves the offer open if Discord cannot acknowledge the click', async () => {
    const { trade, dino } = seed();
    const close = readId(await open('alice'), 'cancel');
    const i = fakeButton({ customId: close, user: 'alice', ephemeral: true });
    const interaction = i.asInteraction();
    if (!interaction.isButton()) throw new Error('Expected a button');
    vi.spyOn(interaction, 'deferUpdate').mockRejectedValueOnce(new Error('synthetic acknowledgement failure'));
    await routeInteraction(ctx, registry(), interaction, hooks);
    expect(status(trade.id)).toMatchObject({ status: 'pending', resolvedAt: null });
    expect(locksFor(ctx, 'alice').dinos.has(dino)).toBe(true);
  });

  it('keeps escrow and reports the paused-trade operation if the database rejects a close', async () => {
    const { trade, dino } = seed();
    const close = readId(await open('alice'), 'cancel');
    ctx.db.$client.exec("CREATE TEMP TRIGGER refuse_close BEFORE UPDATE ON trades BEGIN SELECT RAISE(ABORT, 'synthetic terms'); END");
    const log = vi.spyOn(logger, 'error');
    try {
      const failed = await click(close, 'alice');
      expect(failed.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: 'Reopen /hub to check your open trade offers.' });
      expect(log).toHaveBeenCalledWith({ operation: 'trade.paused', stage: 'dispatch' }, 'interaction handling failed');
    } finally { log.mockRestore(); }
    expect(status(trade.id)).toMatchObject({ status: 'pending', resolvedAt: null });
    expect(locksFor(ctx, 'alice').dinos.has(dino)).toBe(true);
    ctx.db.$client.exec('DROP TRIGGER refuse_close');
    await click(close, 'alice');
    expect(status(trade.id)?.status).toBe('cancelled');
  });

  it('filters other players and pages by offer ID across mixed incoming and outgoing offers', async () => {
    const oldest = seed('bob', 'alice');
    seed(); seed(); seed();
    const unrelated = seed('other', 'bob');
    const page = await open('alice');
    expect(JSON.stringify(page)).not.toContain(`Offer #${unrelated.trade.id}`);
    const older = readId(page, 'list');
    const next = (await click(older, 'alice')).replies[0];
    expect(readId(next, 'decline', oldest.trade.id)).toBeTruthy();
    expect(readId(next, 'list', 0)).toBeTruthy();
  });

  it('checks the private source, participant, role and park on each click', async () => {
    const { trade } = seed();
    const cancel = readId(await open('alice'), 'cancel');
    for (const [id, owner, privateCard] of [
      [cancel, 'other', true], [cancel, 'alice', false], [cancel.replace(':cancel:', ':decline:'), 'alice', true],
    ] as const) {
      await click(id, owner, privateCard);
      expect(status(trade.id)?.status).toBe('pending');
    }
    adminReset(ctx, 'alice');
    expect((await click(cancel, 'alice')).replies[0]).toMatchObject({ content: expect.stringContaining('park has changed') });
  });

  it('leaves an untouched offer usable after a short pause and blocks stale pause buttons', async () => {
    const { trade } = seed();
    const cancel = readId(await open('alice'), 'cancel');
    const accept = () => fakeCommand({ name: 'trade', sub: 'accept', user: 'bob', options: { id: trade.id } });
    for (const sub of ['offer', 'accept']) {
      const blocked = fakeCommand({ name: 'trade', sub, user: 'bob' });
      await routeInteraction(ctx, registry(), blocked.asInteraction());
      expect(blocked.replies[0]).toMatchObject({ content: expect.stringContaining('paused') });
    }
    ctx.config.modules.trading = true;
    expect((await click(cancel, 'alice')).replies[0]).toMatchObject({ content: expect.stringContaining('open again') });
    const resumed = accept();
    await routeInteraction(ctx, registry(), resumed.asInteraction());
    expect(status(trade.id)?.status).toBe('accepted');
  });

  it('ends escrow exactly at the original deadline even with both modules paused', async () => {
    const { trade, dino } = seed();
    const close = readId(await open('bob'), 'decline');
    ctx.config.modules.hub = false;
    ctx.setNow(trade.createdAt + TRADE_EXPIRY_MS - 1);
    expect((await click(close, 'bob')).replies[0]).toMatchObject({ content: expect.stringContaining('paused') });
    expect(locksFor(ctx, 'alice').dinos.has(dino)).toBe(true);
    ctx.setNow(ctx.now() + 1);
    expect(locksFor(ctx, 'alice').dinos.has(dino)).toBe(false);
    ctx.config.modules.hub = true;
    expect((await click(close, 'bob')).replies[0]).toMatchObject({ content: expect.stringContaining('no longer') });
    expect(status(trade.id)).toMatchObject({ status: 'pending', resolvedAt: null });
  });
});
