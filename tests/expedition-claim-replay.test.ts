import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeButton, fakeCommand, makeCtx, testRegistry } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminFastForward, adminReset } from '../src/modules/admin/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { protectPausedHubVisit } from '../src/modules/daily/service.js';
import { activeExpedition, claimExpedition, startExpedition } from '../src/modules/expeditions/service.js';
import { getOrCreateUser } from '../src/modules/park/service.js';

const t = 13 * 86_400_000;
const user = 'p';
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: t });
  Object.assign(ctx.config.modules, { daily: true, park: true, hub: true, expeditions: true, hatchery: true });
  getOrCreateUser(ctx, user, 'Digger');
});
afterEach(() => { ctx.db.$client.close(); });

function command(issued: number, sub = 'claim') {
  return fakeCommand({ name: 'expedition', sub, user, guild: 'g',
    interactionId: sub + issued, createdTimestamp: issued });
}
async function run(i: ReturnType<typeof command> | ReturnType<typeof fakeButton>) {
  await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
  return i.replies[0] as { content?: string; flags?: number };
}
function start() { return startExpedition(ctx, user, 'coastal_dig', 'g'); }
function state() {
  return [ctx.db.select().from(schema.users).get()?.cash, activeExpedition(ctx, user)?.id,
    ctx.db.select().from(schema.eggs).all().length, ctx.db.select().from(schema.dailyQuests).all().length];
}

it('keeps a later trip ready after a failed receipt and repeated first slash claim', async () => {
  const first = start();
  ctx.setNow(first.returnsAt);
  const claim = command(ctx.now());
  vi.spyOn(claim.asChatInput(), 'reply').mockRejectedValueOnce(new Error('receipt lost'));
  const receipt = await run(claim);
  expect(receipt.flags).toBe(MessageFlags.Ephemeral);
  expect(receipt.content).toContain('egg #1');
  expect(receipt.content).toContain('178 cash');
  expect(receipt.content).toContain('Departure rewards · 1× cash · standard egg odds');
  ctx.setNow(ctx.now() + 1);
  const second = start();
  ctx.setNow(second.returnsAt);
  const prior = state();
  expect(prior.slice(0, 3)).toEqual([278, second.id, 1]);
  expect((await run(command(first.returnsAt))).content).toContain('out of date');
  expect(state()).toEqual(prior);
  await run(command(second.returnsAt));
  expect(state().slice(1, 3)).toEqual([undefined, 2]);
});

it.each(['status', 'claim'])('keeps deleted parks absent on a delayed %s', async sub => {
  const trip = start();
  ctx.setNow(trip.returnsAt);
  await run(command(ctx.now(), sub));
  resolveDeletion(ctx, user, beginDeletion(ctx, user)!, true);
  const before = ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
  expect((await run(command(ctx.now(), sub))).flags).toBe(MessageFlags.Ephemeral);
  expect(state()).toEqual([undefined, undefined, 0, 0]);
  expect(ctx.db.$client.prepare('SELECT total_changes()').pluck().get()).toBe(before);
});

it('refuses a late first delivery and a previously rejected early claim without drawing a board', async () => {
  const trip = start();
  ctx.setNow(t + 1);
  expect((await run(command(t + 1))).content).toContain('not returned');
  ctx.setNow(trip.returnsAt);
  expect((await run(command(t + 1))).content).toContain('out of date');
  expect((await run(command(t + 2))).content).toContain('before the crew returned');
  expect(state()).toEqual([300, trip.id, 0, 0]);
  await run(command(ctx.now()));
  expect(state()[2]).toBe(1);
});

it.each(['slash', 'button'])('keeps ready loot available via %s behind a saved Daily date', async via => {
  const trip = start();
  ctx.setNow(trip.returnsAt);
  ctx.config.modules.daily = false;
  protectPausedHubVisit(ctx, user, t + 86_400_000);
  ctx.config.modules.daily = true;
  await run(command(t + 5));
  expect(state().slice(1, 3)).toEqual([trip.id, 0]);
  await run(via === 'slash' ? command(ctx.now()) : fakeButton({ customId: `exp:claim:${user}:${trip.id}`, user, ephemeral: true }));
  expect(state().slice(1, 3)).toEqual([undefined, 1]);
});

it('rejects an old request after a reset and a time advance, then accepts a fresh claim', async () => {
  start();
  ctx.setNow(t + 2);
  adminReset(ctx, user);
  const second = start();
  expect((await run(command(t + 1))).content).toContain('out of date');
  ctx.setNow(t + 10);
  adminFastForward(ctx, user, 1);
  for (const issued of [t + 1, t + 8]) expect((await run(command(issued))).content).toContain('out of date');
  expect(state().slice(1, 3)).toEqual([second.id, 0]);
  ctx.setNow(t + 11);
  await run(command(ctx.now()));
  expect(state().slice(1, 3)).toEqual([undefined, 1]);
});

it('retires delayed slash requests when a button collects the first of two ready legacy trips', async () => {
  const first = start();
  const other = ctx.db.insert(schema.expeditions).values({ userId: user, siteId: first.siteId,
    departedAt: t, returnsAt: first.returnsAt }).returning().get();
  const paidAt = first.returnsAt + 10;
  ctx.setNow(paidAt);
  await run(fakeButton({ customId: `exp:claim:${user}:${first.id}`, user, ephemeral: true }));
  expect(state().slice(1, 3)).toEqual([other.id, 1]);
  for (const stamp of [paidAt - 1, paidAt]) {
    expect((await run(command(stamp))).content).toContain('out of date');
    expect(state().slice(1, 3)).toEqual([other.id, 1]);
  }
  ctx.setNow(paidAt + 1);
  await run(command(ctx.now()));
  expect(state().slice(1, 3)).toEqual([undefined, 2]);
});

it.each(['reset', 'delete'])('keeps a button payout cutoff across a clock correction and %s', async kind => {
  const first = start();
  const paidAt = first.returnsAt + 100;
  ctx.setNow(paidAt);
  await run(fakeButton({ customId: `exp:claim:${user}:${first.id}`, user, ephemeral: true }));
  expect((await run(command(paidAt))).content).toContain('out of date');
  ctx.setNow(t + 1);
  if (kind === 'reset') adminReset(ctx, user);
  else {
    resolveDeletion(ctx, user, beginDeletion(ctx, user)!, true);
    getOrCreateUser(ctx, user, 'Digger');
  }
  const second = start();
  expect(second.returnsAt).toBeLessThan(paidAt);
  ctx.setNow(paidAt + 1);
  const before = state();
  expect(before.slice(0, 3)).toEqual([300, second.id, 0]);
  await run(command(paidAt));
  expect(state()).toEqual(before);
  await run(command(ctx.now()));
  expect(state().slice(1, 3)).toEqual([undefined, 1]);
});

it('retires a claim made while deleted before a clock correction and reopening', async () => {
  resolveDeletion(ctx, user, beginDeletion(ctx, user)!, true);
  const absentAt = t + 2_000_000;
  ctx.setNow(absentAt);
  expect((await run(command(absentAt))).content).toContain('no expedition');
  expect(state()).toEqual([undefined, undefined, 0, 0]);
  ctx.setNow(t + 10);
  getOrCreateUser(ctx, user, 'Digger');
  const trip = start();
  expect(trip.returnsAt).toBeLessThan(absentAt);
  ctx.setNow(absentAt + 1);
  const before = state();
  await run(command(absentAt));
  expect(state()).toEqual(before);
  await run(command(ctx.now()));
  expect(state().slice(1, 3)).toEqual([undefined, 1]);
});

it.each([false, true])('retires requests issued while paying a legacy trip, interrupted=%s', async interrupted => {
  const first = start();
  const second = ctx.db.insert(schema.expeditions).values({ userId: user, siteId: first.siteId,
    departedAt: t, returnsAt: first.returnsAt }).returning().get();
  const at = first.returnsAt;
  ctx.setNow(at);
  const collect = () => claimExpedition(ctx, user, first.id, () => {
    ctx.setNow(at + 10);
    return ctx;
  });
  if (interrupted) ctx.db.transaction(collect);
  else collect();
  ctx.setNow(at + 11);
  await run(command(at + 5));
  expect(state().slice(1, 3)).toEqual([second.id, 1]);
  ctx.setNow(at + 12);
  await run(command(ctx.now()));
  expect(state().slice(1, 3)).toEqual([undefined, 2]);
});

it('recovers a pending owner clock change without consuming the newly ready trip', async () => {
  const trip = start();
  ctx.setNow(t + 10);
  ctx.db.transaction(() => {
    adminFastForward(ctx, user, 1);
    ctx.setNow(t + 15);
  });
  // The process stopped after the outer commit and before verification.
  ctx.setNow(t + 20);
  expect((await run(command(t + 12))).content).toContain('clock changed');
  expect((await run(command(t + 14))).content).toContain('out of date');
  expect(state().slice(1, 3)).toEqual([trip.id, 0]);
  ctx.setNow(t + 21);
  await run(command(ctx.now()));
  expect(state().slice(1, 3)).toEqual([undefined, 1]);
});

it('allows a retry if a final stat failure rolled the payout back', async () => {
  const trip = start();
  ctx.setNow(trip.returnsAt);
  ctx.db.$client.exec("CREATE TRIGGER fail_claim BEFORE INSERT ON user_stats BEGIN SELECT RAISE(ABORT,'stat unavailable'); END");
  await run(command(ctx.now()));
  expect(state()).toEqual([300, trip.id, 0, 0]);
  expect(ctx.db.select().from(schema.users).get()?.digClaimThrough).toBeNull();
  ctx.db.$client.exec('DROP TRIGGER fail_claim');
  await run(command(ctx.now()));
  expect(state().slice(1, 3)).toEqual([undefined, 1]);
});
