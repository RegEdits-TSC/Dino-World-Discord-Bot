import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeButton, fakeCommand, makeCtx, testRegistry } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { protectPausedHubVisit } from '../src/modules/daily/service.js';
import { activeExpedition, claimExpedition, startExpedition } from '../src/modules/expeditions/service.js';
import { getOrCreateUser, openParkFromHub, verifyHubOpening } from '../src/modules/park/service.js';

const day = 86_400_000;
const t = 13 * day;
const uid = '12345678901234567890';
const coast = 'coastal_dig:200:900000:1,0';
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: t });
  Object.assign(ctx.config.modules, { hub: true, daily: false, expeditions: true, hatchery: true });
});
afterEach(() => { ctx.db.$client.close(); });

function send(id = 'one', createdTimestamp = t + 1, site = coast) {
  return fakeCommand({ name: 'expedition', sub: 'start', user: uid, guild: 'g', interactionId: id, createdTimestamp, options: { site } });
}
function click(customId: string, ephemeral = true, user = uid) {
  return fakeButton({ customId, ephemeral, user, guild: 'g' });
}
async function run(i: ReturnType<typeof send> | ReturnType<typeof click>) {
  await routeInteraction(ctx, testRegistry, i.asInteraction(), ctx.config.modules.daily ? dailyRouterHooks : undefined);
  return i.replies[0] as { flags?: number; content?: string; components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
}
function button(reply: Awaited<ReturnType<typeof run>>) {
  expect(reply.flags).toBe(MessageFlags.Ephemeral);
  const id = reply.components[0].toJSON().components[0].custom_id;
  expect(id.length).toBeLessThanOrEqual(100);
  return id;
}
function totals() {
  return [ctx.db.select().from(schema.users).get()?.cash, ctx.db.select().from(schema.expeditions).all().length,
    ctx.db.select().from(schema.timers).all().filter(timer => timer.kind === 'expedition_return').length];
}
function finish() {
  ctx.setNow(activeExpedition(ctx, uid)!.returnsAt);
  claimExpedition(ctx, uid);
}

it('quotes a first dig privately, then opens once even with duplicate cards and a lost reply', async () => {
  ctx.config.modules.daily = true;
  const card = await run(send());
  expect(JSON.stringify(card)).toMatch(/Open your park/);
  expect(JSON.stringify(card)).toContain('200 cash · 15m · 1× cash · standard egg odds');
  const id = button(card);
  expect(button(await run(send()))).toBe(id);
  await run(click(id, false));
  await run(click(id, true, 'someone'));
  await run(click(id + 'x'));
  expect(totals()).toEqual([undefined, 0, 0]);
  expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  const paid = click(id);
  vi.spyOn(paid.asInteraction() as ButtonInteraction, 'update').mockRejectedValueOnce(new Error('lost'));
  const [fallback, duplicate] = await Promise.all([run(paid), run(click(id))]);
  expect(fallback).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/expedition status') });
  expect(duplicate.content).toContain('already paid');
  expect(totals()).toEqual([300, 1, 1]);
  expect(ctx.db.select().from(schema.dailyQuests).all().length).toBeGreaterThan(0);
  finish();
  const prior = totals();
  for (const i of [click(id), send()]) expect((await run(i)).content).toContain('already paid');
  expect(totals()).toEqual(prior);
});

it.each(['egg', 'dig'])('never uses the opening %s payment as proof for a delayed slash command', async kind => {
  const first = kind === 'egg' ? fakeCommand({ name: 'shop', sub: 'egg', user: uid, interactionId: 'opening',
    createdTimestamp: t - 1, options: { rarity: 'common' } }) : send('opening', t - 1);
  await run(click(button(await run(first))));
  if (kind === 'dig') finish();
  else expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(1);
  ctx.db.update(schema.users).set({ cash: 1000 }).run();
  // Issued after the opening writer sampled t, but before it committed.
  const order = button(await run(send('delayed', t + 1)));
  expect(totals()[0]).toBe(1000);
  ctx.setNow(ctx.now() + 2);
  await run(click(order));
  expect(totals()[0]).toBe(800);
  finish();
  const before = totals()[0]!;
  await run(send('fresh', ctx.now() + 1));
  expect(totals()[0]).toBe(before - 200);
});

it.each(['egg', 'dig'])('requires review for an %s command issued inside the opening Hub transaction', async kind => {
  ctx.db.transaction(() => {
    openParkFromHub(ctx, uid, 'Digger', t);
    ctx.setNow(t + 2);
    expect(ctx.db.select().from(schema.users).get()?.hubVerifiedAt).toBeNull();
  });
  verifyHubOpening(ctx, uid);
  expect(ctx.db.select().from(schema.users).get()?.hubVerifiedAt).toBe(t + 2);
  const order = (issued: number) => kind === 'egg' ? fakeCommand({ name: 'shop', sub: 'egg', user: uid,
    createdTimestamp: issued, options: { rarity: 'common' } }) : send(String(issued), issued);
  for (const issued of [t + 1, t + 2]) {
    button(await run(order(issued)));
    expect(totals()).toEqual([500, 0, 0]);
  }
  await run(order(t + 3));
  expect(totals()[0]).toBe(kind === 'egg' ? 100 : 300);
});

it('keeps a verified departure one-step and prevents a second payment after claim or restart', async () => {
  openParkFromHub(ctx, uid, 'Digger', t);
  const first = send();
  vi.spyOn(first.asChatInput(), 'reply').mockRejectedValueOnce(new Error('lost'));
  expect((await run(first)).content).toContain('/expedition status');
  expect(totals()).toEqual([300, 1, 1]);
  finish();
  const before = totals();
  ctx = makeCtx({ db: ctx.db, nowMs: ctx.now() });
  expect((await run(send())).content).toContain('already paid');
  expect(totals()).toEqual(before);
  const log = ctx.db.select().from(schema.txLog).all().filter(row => row.purchaseMessageId);
  expect(log).toHaveLength(1);
  expect(log[0].purchaseMessageId).toMatch(/^dig:/);
  await run(send('second', ctx.now() + 1));
  expect(totals()[1]).toBe(2);
});

it.each(['reset', 'delete'])('retires a paid command and an outstanding preview on %s', async action => {
  getOrCreateUser(ctx, uid, 'Digger');
  const preview = button(await run(send('preview')));
  openParkFromHub(ctx, uid, 'Digger', t + 2);
  await run(send('paid', t + 3));
  expect(totals()).toEqual([300, 1, 1]);
  if (action === 'reset') adminReset(ctx, uid);
  else resolveDeletion(ctx, uid, beginDeletion(ctx, uid)!, true);
  const before = totals();
  for (const i of [send('paid', t + 3), click(preview), send('preview')]) await run(i);
  expect(totals()).toEqual(before);
  expect(before[0]).toBe(action === 'reset' ? 500 : undefined);
  // A missing park must wait until after the retired departure, even if
  // the host clock was behind Discord. Reset retains its existing park.
  if (action === 'delete') {
    expect(openParkFromHub(ctx, uid, 'Digger', t + 1)).toBe(false);
    expect(totals()).toEqual(before);
  }
  expect(openParkFromHub(ctx, uid, 'Digger', action === 'delete' ? t + 4 : t + 1)).toBe(true);
  await run(send('paid', t + 3));
  expect(totals()).toEqual([500, 0, 0]);
});

it('retires anonymous previews on removal even with delayed lifecycle timestamps', async () => {
  const id = button(await run(send()));
  getOrCreateUser(ctx, uid, 'Digger');
  resolveDeletion(ctx, uid, beginDeletion(ctx, uid)!, true);
  expect((await run(click(id))).content).toContain('expired');
  expect((await run(send())).content).toContain('expired');
  expect(totals()).toEqual([undefined, 0, 0]);
});

it('rechecks terms and the last departure before accepting an unverified order', async () => {
  getOrCreateUser(ctx, uid, 'Digger');
  const id = button(await run(send()));
  ctx.setNow(t + day);
  expect((await run(click(id))).content).toContain('changed');
  ctx.setNow(t);
  startExpedition(ctx, uid, 'coastal_dig', null);
  finish();
  const prior = totals();
  expect((await run(click(id))).content).toContain('changed');
  expect(button(await run(send()))).not.toBe(id);
  expect(totals()).toEqual(prior);
});

it('requires confirmation when a previously refused order becomes affordable', async () => {
  openParkFromHub(ctx, uid, 'Digger', t);
  ctx.db.update(schema.users).set({ cash: 10 }).run();
  expect((await run(send())).content).toContain('Not enough cash');
  ctx.db.update(schema.users).set({ cash: 500 }).run();
  const id = button(await run(send()));
  expect(totals()).toEqual([500, 0, 0]);
  await run(click(id));
  expect(totals()).toEqual([300, 1, 1]);
});

it('keeps the longest private quote inside Discord limits', async () => {
  getOrCreateUser(ctx, uid, 'Digger');
  ctx.db.update(schema.users).set({ ratingHighWater: 1000 }).run();
  expect(button(await run(send('long', Number.MAX_SAFE_INTEGER, 'containment_site')))).toContain('containment_site');
});

it.each([true, false])('blocks every new departure behind a saved day with Daily=%s, without blocking loot', async daily => {
  openParkFromHub(ctx, uid, 'Digger', t);
  const first = button(await run(click(`exp:again:${uid}:coastal_dig:first`)));
  const repeat = button(await run(click(`exp:again:${uid}:coastal_dig`)));
  protectPausedHubVisit(ctx, uid, t + day);
  ctx.config.modules.daily = daily;
  const before = ctx.db.select().from(schema.dailyQuests).all();
  for (const i of [send('one', t + 1, 'coastal_dig'), click(first), click(repeat)]) {
    expect((await run(i)).content).toContain('UTC');
    expect(totals()).toEqual([500, 0, 0]);
  }
  expect(ctx.db.select().from(schema.dailyQuests).all()).toEqual(before);
  ctx.setNow(t + day);
  expect(button(await run(send('one', t + 1, 'coastal_dig')))).toContain('exp:go:');
  startExpedition(ctx, uid, 'coastal_dig', null);
  ctx.config.modules.daily = false;
  protectPausedHubVisit(ctx, uid, t + 2 * day);
  ctx.config.modules.daily = daily;
  finish();
  expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(1);
});

it('rolls back park opening, receipt, progress and departure together on timer failure', async () => {
  const id = button(await run(send()));
  ctx.config.modules.daily = true;
  ctx.db.$client.exec("CREATE TRIGGER reject_timer BEFORE INSERT ON timers BEGIN SELECT RAISE(ABORT, 'timer failed'); END");
  await run(click(id));
  expect(totals()).toEqual([undefined, 0, 0]);
  expect(ctx.db.select().from(schema.txLog).all()).toEqual([]);
  expect(ctx.db.select().from(schema.dailyQuests).all()).toEqual([]);
  ctx.db.$client.exec('DROP TRIGGER reject_timer');
  await run(click(id));
  expect(totals()).toEqual([300, 1, 1]);
});
