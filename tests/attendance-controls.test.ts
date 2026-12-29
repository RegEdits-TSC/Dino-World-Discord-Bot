import { parkControlKey } from '../src/modules/park/control-key.js';
import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { ATTENDANCE_MILESTONES } from '../src/data/attendance.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { pruneOwnerHistory } from '../src/modules/admin/history.js';
import { adminReset } from '../src/modules/admin/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { hubView } from '../src/modules/hub/service.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { fakeButton, fakeCommand, makeCtx, replyText, testRegistry } from './harness.js';

const user = '12345678901234567890';
let ctx: ReturnType<typeof makeCtx>;
const park = () => ctx.db.select().from(schema.users).get()!;
const reach = () => ctx.db.update(schema.users).set({ attendanceHighWater: 1800 }).run();
beforeEach(() => {
  ctx = makeCtx({ nowMs: 1_000_000 });
  Object.assign(ctx.config.modules, { guests: true, daily: true, hub: true, park: true });
  getOrCreateUser(ctx, user, 'Keeper');
  reach();
});
afterEach(() => ctx.db.$client.close());

async function issue(source: string, index = 0) {
  if (source === 'hub') {
    const row = hubView(ctx, user).find(row => row.id === 'guests-claimable')!;
    return row.control!.customId;
  }
  const i = source === 'prestige'
    ? fakeButton({ user, customId: `park:goto:guests:${user}:${parkControlKey(ctx, user)}`, ephemeral: true })
    : fakeCommand({ name: 'guests', sub: source, user, guild: 'g' });
  await routeInteraction(ctx, testRegistry, i.asInteraction());
  const card = JSON.parse(JSON.stringify(i.replies[0]));
  expect(card.components[0].components).toHaveLength(5);
  expect(card.components[1].components).toHaveLength(1);
  return card.components[0].components[index].custom_id as string;
}

async function click(id: string, who = user) {
  const i = fakeButton({ customId: id, user: who, ephemeral: true });
  await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
  return i;
}

it.each(['view', 'claim'])('keeps /guests %s private with and without earned milestones', async sub => {
  for (const best of [0, 1800]) {
    ctx.db.update(schema.users).set({ attendanceHighWater: best }).run();
    const cmd = fakeCommand({ name: 'guests', sub, user, guild: 'g' });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
    expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, embeds: [expect.anything()] });
    for (const reply of cmd.replies) expect(reply).toMatchObject({ flags: MessageFlags.Ephemeral });
  }
});

it('replies privately to a valid older public card without editing the channel', async () => {
  const id = await issue('view');
  const before = park().cash;
  for (const who of ['other', user, user]) {
    const btn = fakeButton({ user: who, customId: id, guild: 'g', ephemeral: false });
    await routeInteraction(ctx, testRegistry, btn.asInteraction(), dailyRouterHooks);
    expect(btn.replyKinds?.[0]).toBe('reply');
    for (const reply of btn.replies) expect(reply).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(park().cash).toBe(who === user ? before + 250_000 : before);
  }
  expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(1);
});

it.each(['view', 'claim', 'prestige', 'hub'])('expires a %s card across reset even after the same threshold is reached', async source => {
  const id = await issue(source);
  expect(id.length).toBeLessThanOrEqual(100);
  expect(id).toMatch(/^guests:reward:/);
  ctx.setNow(ctx.now() + 10);
  adminReset(ctx, user);
  reach();
  const before = park();
  const stale = await click(id);
  expect(park()).toEqual(before);
  expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
  expect(stale.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  expect(replyText(stale.replies[0])).toContain('/guests claim');
  await click(await issue(source));
  expect(park().cash).toBe(before.cash + 250_000);
});

it('distinguishes simultaneous resets even after owner history expires', async () => {
  const original = await issue('claim');
  adminReset(ctx, user);
  reach();
  const second = await issue('claim');
  adminReset(ctx, user);
  reach();
  const current = await issue('claim');
  expect(new Set([original, second, current]).size).toBe(3);
  expect(ctx.db.select().from(schema.ownerActions).all()).toHaveLength(2);
  ctx.setNow(ctx.now() + 31 * 86_400_000);
  pruneOwnerHistory(ctx);
  expect(ctx.db.select().from(schema.ownerActions).all()).toHaveLength(0);
  expect(await issue('claim')).toBe(current);
  const before = park().cash;
  await click(original);
  await click(second);
  expect(park().cash).toBe(before);
  await click(current);
  expect(park().cash).toBe(before + 250_000);
});

it('retires unbound cards and old accounts while preserving a genuine card through restart', async () => {
  const old = await issue('claim');
  expect(resolveDeletion(ctx, user, beginDeletion(ctx, user)!, true)).toBe('deleted');
  ctx.setNow(ctx.now() + 50);
  getOrCreateUser(ctx, user, 'Fresh');
  reach();
  const current = await issue('claim');
  ctx = makeCtx({ db: ctx.db, nowMs: ctx.now() + 50, config: ctx.config });
  const before = park();
  for (const id of [old, `guests:claim:${user}:200`, current + ':extra']) await click(id);
  await click(current, 'another');
  expect(park()).toEqual(before);
  expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(0);
  await click(current);
  await click(current);
  expect(park().cash).toBe(before.cash + 250_000);
  expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(1);
});

it('keeps the earned threshold when terms change and requires a fresh claim', async () => {
  const old = await issue('claim');
  const reward = ATTENDANCE_MILESTONES[0].reward;
  const price = reward.cash!;
  const before = park().cash;
  try {
    reward.cash = 1;
    await click(old);
    expect(park().cash).toBe(before);
    expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(0);
    await click(await issue('claim'));
    expect(park().cash).toBe(before + 1);
  } finally { reward.cash = price; }
});

it('does not prepare a board for an unknown guest action', async () => {
  const before = park();
  await click(`guests:unknown:${user}`);
  expect(park()).toEqual(before);
  expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
});

it('rolls back cash, progress and the claim if the egg cannot be granted, then permits a retry', async () => {
  const id = await issue('claim', 1);
  const before = park();
  ctx.db.$client.exec(`CREATE TRIGGER stop_egg BEFORE INSERT ON eggs
    BEGIN SELECT RAISE(ABORT, 'synthetic egg failure'); END;`);
  const failed = await click(id);
  expect(failed.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  expect(park()).toEqual(before);
  for (const table of [schema.attendanceClaims, schema.txLog, schema.eggs, schema.dailyQuests, schema.seasonProgress]) {
    expect(ctx.db.select().from(table).all()).toHaveLength(0);
  }
  ctx.db.$client.exec('DROP TRIGGER stop_egg');
  await click(id);
  await click(id);
  expect(park().cash).toBe(before.cash + 750_000);
  expect(ctx.db.select().from(schema.eggs).all()).toMatchObject([{ rarity: 'rare', source: 'guests' }]);
  expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(1);
});

it('does not refresh a reset park while a claim receipt is being edited', async () => {
  const id = await issue('hub');
  const i = fakeButton({ user, customId: id, ephemeral: true }).asInteraction();
  if (!i.isButton()) throw new Error('Expected a button');
  const update = vi.spyOn(i, 'update').mockImplementationOnce(async () => {
    adminReset(ctx, user);
    return {} as never;
  });
  await routeInteraction(ctx, testRegistry, i, dailyRouterHooks);
  expect(update).toHaveBeenCalledOnce();
  expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(0);
});

it.each(['claim', 'hub'])('recovers a private receipt after failed %s delivery and pays only once', async source => {
  const id = await issue(source);
  const before = park().cash;
  const btn = fakeButton({ customId: id, user, guild: 'g', ephemeral: source === 'hub' });
  const i = btn.asInteraction();
  if (!i.isButton()) throw new Error('Expected a button');
  if (source === 'hub') vi.spyOn(i, 'update').mockRejectedValueOnce(new Error('lost edit'));
  else vi.spyOn(i, 'reply').mockRejectedValueOnce(new Error('lost private reply'));
  await routeInteraction(ctx, testRegistry, i, dailyRouterHooks);
  expect(btn.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  expect(replyText(btn.replies[0])).toContain('Opening Day');
  const duplicate = fakeButton({ customId: id, user, guild: 'g', ephemeral: source === 'hub' });
  await routeInteraction(ctx, testRegistry, duplicate.asInteraction(), dailyRouterHooks);
  expect(duplicate.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  expect(park().cash).toBe(before + 250_000);
  expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(1);
});
