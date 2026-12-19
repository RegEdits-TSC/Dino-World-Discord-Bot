import { describe, expect, it, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import { routeInteraction } from '../src/core/router.js';
import { eq } from 'drizzle-orm';
import { DAY_MS } from '../src/core/clock.js';
import { latestHatch, pruneHatchReceipts } from '../src/core/hatch-receipts.js';
import { fakeButton, fakeCommand, makeCtx, testRegistry } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { adminGive, adminReset, adminFastForward } from '../src/modules/admin/service.js';
import { createTrade, acceptTrade } from '../src/modules/trading/service.js';
import { TRADE_MIN_RATING } from '../src/data/trade.js';
import { hatchEgg, incubateEgg } from '../src/modules/hatchery/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';

function tradedPair() {
  const ctx = makeCtx({ nowMs: 1000 });
  for (const id of ['sender', 'recipient']) getOrCreateUser(ctx, id, 'Private name');
  for (let i = 0; i < 2; i++) adminGive(ctx, 'sender', { eggRarity: 'common' });
  ctx.db.update(schema.users).set({ parkRating: TRADE_MIN_RATING }).run();
  const empty = { cash: 0, foods: {}, eggIds: [], dinoIds: [] };
  const ids = ctx.db.select().from(schema.eggs).orderBy(schema.eggs.id).all().map(e => e.id);
  const deal = createTrade(ctx, 'sender', 'recipient', { ...empty, eggIds: ids }, empty);
  acceptTrade(ctx, 'recipient', deal.id);
  ctx.db.insert(schema.lots).values({ userId: 'recipient', kind: 'hatchery_lab', name: 'Lab', type: 'facility', level: 2 }).run();
  const due = ids.map(id => incubateEgg(ctx, 'recipient', id, null).hatchesAt!);
  ctx.setNow(Math.max(...due));
  return { ctx, ids };
}

type Fixture = ReturnType<typeof makeCtx>;
const receipts = (ctx: Fixture) => ctx.db.select().from(schema.hatchReceipts).orderBy(schema.hatchReceipts.id).all();

function control(payload: unknown, label: string) {
  const card = payload as { components?: { toJSON(): { components: { custom_id: string; label: string }[] } }[] };
  return card.components?.flatMap(row => row.toJSON().components).find(c => c.label === label)?.custom_id;
}

async function entry(ctx: Fixture, admin = false, user = admin ? 'owner' : 'recipient') {
  const i = fakeCommand(admin ? { name: 'admin', sub: 'inspect', user, options: { user: 'recipient' } }
    : { name: 'eggs', user });
  await routeInteraction(ctx, testRegistry, i.asInteraction());
  expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  return i.replies[0];
}

async function read(ctx: Fixture, customId: string, user = 'recipient', ephemeral = true, componentIds?: string[]) {
  const i = fakeButton({ user, customId, ephemeral, componentIds, guild: 'guild' });
  const touched = vi.fn();
  await routeInteraction(ctx, testRegistry, i.asInteraction(), { preDispatch: touched, postDispatch: touched });
  expect(touched).not.toHaveBeenCalled();
  return i;
}

describe('private hatch receipt access', () => {
  it.each([false, true])('opens a private receipt and pages between simultaneous hatches (support %s)', async admin => {
    const { ctx, ids } = tradedPair();
    expect(control(await entry(ctx, admin), 'Hatch receipts')).toBeUndefined();
    const first = hatchEgg(ctx, 'recipient', ids[1]);
    const last = hatchEgg(ctx, 'recipient', ids[0]);
    const card = await entry(ctx, admin);
    if (admin) expect(control(card, 'History')).toBeTruthy();
    const user = admin ? 'owner' : 'recipient';
    const open = control(card, 'Hatch receipts');
    expect(open).toBeTruthy();
    const latest = await read(ctx, open!, user);
    expect(latest.replyKinds).toEqual(['reply']);
    expect(latest.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral,
      content: expect.stringContaining('Egg #' + ids[0] + ' → Dinosaur #' + last.dinoId) });
    expect(JSON.stringify(latest.replies)).not.toMatch(/sender|Private name/);
    expect(latest.replies[0]).toMatchObject({ content: expect.stringContaining('pass down from a parent') });
    const older = await read(ctx, control(latest.replies[0], 'Older')!, user);
    expect(older.replyKinds).toEqual(['update']);
    expect(older.replies[0]).toMatchObject({
      content: expect.stringContaining('Egg #' + ids[1] + ' → Dinosaur #' + first.dinoId) });
    const newer = await read(ctx, control(older.replies[0], 'Newer')!, user);
    expect(newer.replies[0]).toMatchObject({ content: (latest.replies[0] as { content: string }).content });
  });

  it('rejects partners, other users, public copies and buttons absent from the original message', async () => {
    const { ctx, ids } = tradedPair();
    hatchEgg(ctx, 'recipient', ids[0]);
    expect(control(await entry(ctx, false, 'sender'), 'Hatch receipts')).toBeUndefined();
    expect(control(await entry(ctx, true, 'sender'), 'Hatch receipts')).toBeUndefined();
    for (const admin of [false, true]) {
      const id = control(await entry(ctx, admin), 'Hatch receipts')!;
      const user = admin ? 'owner' : 'recipient';
      expect(id).toBeTruthy();
      for (const invalid of [await read(ctx, id, 'sender'), await read(ctx, id, 'serverAdmin'),
        await read(ctx, id, admin ? 'recipient' : 'owner'), await read(ctx, id, user, false),
        await read(ctx, id + ':extra', user), await read(ctx, id, user, true, [])]) {
        expect(invalid.replies).toEqual([]);
      }
    }
  });

  it('keeps receipts on page two and scopes both the anchor and neighbors to the hatching park', async () => {
    const { ctx, ids } = tradedPair();
    hatchEgg(ctx, 'recipient', ids[0]);
    const own = receipts(ctx)[0];
    ctx.db.insert(schema.hatchReceipts).values({ ...own, id: own.id + 1, userId: 'sender' }).run();
    for (let n = 0; n < 10; n++) adminGive(ctx, 'recipient', { eggRarity: 'common' });
    const card = await entry(ctx);
    const next = fakeButton({ user: 'recipient', customId: control(card, 'Next ▶')!, ephemeral: true });
    await routeInteraction(ctx, testRegistry, next.asInteraction());
    const id = control(next.replies[0], 'Hatch receipts')!;
    expect(id).toBeTruthy();
    const opened = await read(ctx, id);
    expect(control(opened.replies[0], 'Newer')).toBeUndefined();
    const wrongPark = await read(ctx, id.replace(':' + own.id + ':open', ':' + (own.id + 1) + ':open'));
    expect(wrongPark.replies[0]).toMatchObject({ content: expect.stringContaining('no longer available') });
  });

  it('rejects a different hatch at a reused receipt number after a snapshot rewind', async () => {
    // Two continuations of the same park, time, egg number and receipt sequence.
    const original = tradedPair();
    const restored = tradedPair();
    for (const [fixture, speciesId] of [[original, 'triceratops'], [restored, 'lesothosaurus']] as const) {
      fixture.ctx.db.update(schema.eggs).set({ speciesId }).run();
      hatchEgg(fixture.ctx, 'recipient', fixture.ids[0]);
    }
    const [before, after] = [receipts(original.ctx)[0], receipts(restored.ctx)[0]];
    expect(after.id).toBe(before.id);
    expect(after.hatchedAt).toBe(before.hatchedAt);
    expect(after.speciesId).not.toBe(before.speciesId);
    for (const admin of [false, true]) {
      const old = control(await entry(original.ctx, admin), 'Hatch receipts')!;
      const result = await read(restored.ctx, old, admin ? 'owner' : 'recipient');
      expect(result.replies[0]).toMatchObject({ content: expect.stringContaining('no longer available') });
    }
  });

  it.each(['reset', 'delete', 'expiry'])('never retargets an old control after %s', async action => {
    const { ctx, ids } = tradedPair();
    hatchEgg(ctx, 'recipient', ids[0]);
    const saved = [control(await entry(ctx), 'Hatch receipts')!, control(await entry(ctx, true), 'Hatch receipts')!];
    expect(saved.every(Boolean)).toBe(true);
    if (action === 'expiry') ctx.setNow(ctx.now() + 30 * DAY_MS);
    else if (action === 'reset') adminReset(ctx, 'recipient');
    else resolveDeletion(ctx, 'recipient', beginDeletion(ctx, 'recipient')!, true);
    getOrCreateUser(ctx, 'recipient', 'Reopened');
    const egg = ctx.db.insert(schema.eggs).values({ userId: 'recipient', source: 'shop', speciesId: 'triceratops',
      rarity: 'common', obtainedAt: 1, incubationStartedAt: 2, hatchesAt: 10 }).returning().get();
    hatchEgg(ctx, 'recipient', egg.id);
    for (const [n, id] of saved.entries()) {
      const result = await read(ctx, id, n ? 'owner' : 'recipient');
      expect(result.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral,
        content: expect.stringContaining('no longer available') });
      expect(JSON.stringify(result.replies)).not.toContain('Triceratops');
    }
  });
});

describe('private hatch evidence', () => {
  it.each([false, true])('links eggs to actual outcomes for simultaneous hatches (reverse order %s)', reverse => {
    const { ctx, ids } = tradedPair();
    if (reverse) ids.reverse();
    const results = ids.map(id => hatchEgg(ctx, 'recipient', id));
    expect(ctx.db.select().from(schema.eggs).all()).toEqual([]);
    expect(receipts(ctx)).toEqual(results.map((r, n) => ({
      id: n + 1, eggId: ids[n], dinoId: r.dinoId, userId: 'recipient', speciesId: r.species.id,
      source: 'admin', viaTrade: true, hatchedAt: ctx.now(),
    })));
    expect(() => hatchEgg(ctx, 'recipient', ids[0])).toThrow(/own/);
    expect(receipts(ctx)).toHaveLength(2);
    expect(ctx.notifications).toHaveLength(0);
  });

  it('keeps both the egg and park progress unchanged on a failed receipt insert', () => {
    const { ctx, ids } = tradedPair();
    const before = () => [schema.eggs, schema.dinos, schema.users, schema.speciesSeen,
      schema.seasonProgress, schema.userStats, schema.lots, schema.txLog].map(t => ctx.db.select().from(t).all());
    const initial = before();
    ctx.db.$client.exec("CREATE TRIGGER offline BEFORE INSERT ON hatch_receipts BEGIN SELECT RAISE(ABORT,'offline'); END");
    expect(() => hatchEgg(ctx, 'recipient', ids[0])).toThrow();
    expect(before()).toEqual(initial);
    expect(receipts(ctx)).toHaveLength(0);
    ctx.db.$client.exec('DROP TRIGGER offline');
    hatchEgg(ctx, 'recipient', ids[0]);
    expect(receipts(ctx)).toHaveLength(1);
  });

  it.each(['reset', 'delete'])('only clears the hatching park on %s', action => {
    const { ctx, ids } = tradedPair();
    hatchEgg(ctx, 'recipient', ids[0]);
    const original = receipts(ctx);
    adminFastForward(ctx, 'recipient', 720);
    adminReset(ctx, 'sender');
    expect(receipts(ctx)).toEqual(original);
    if (action === 'reset') adminReset(ctx, 'recipient');
    else expect(resolveDeletion(ctx, 'recipient', beginDeletion(ctx, 'recipient')!, true)).toBe('deleted');
    expect(receipts(ctx)).toEqual([]);
  });

  it('excludes and purges the exact 30-day boundary even when the hatchery is paused', () => {
    const { ctx, ids } = tradedPair();
    hatchEgg(ctx, 'recipient', ids[0]);
    const at = ctx.now();
    ctx.setNow(at + 1);
    hatchEgg(ctx, 'recipient', ids[1]);
    ctx.config.modules.hatchery = false;
    ctx.setNow(at + 30 * DAY_MS - 1);
    pruneHatchReceipts(ctx);
    expect(receipts(ctx)).toHaveLength(2);
    expect(latestHatch(ctx, 'sender')).toBeUndefined();
    ctx.setNow(at + 30 * DAY_MS);
    pruneHatchReceipts(ctx);
    expect(receipts(ctx)).toMatchObject([{ eggId: ids[1] }]);
    expect(latestHatch(ctx, 'recipient')?.id).toBe(receipts(ctx)[0].id);
    ctx.setNow(ctx.now() + 1);
    expect(latestHatch(ctx, 'recipient')).toBeUndefined();
    pruneHatchReceipts(ctx);
    expect(receipts(ctx)).toEqual([]);
    expect(ctx.db.select().from(schema.dinos).all()).toHaveLength(2);
  });

  it('keeps the egg source separate from inherited trade status and excludes private details', () => {
    const ctx = makeCtx({ nowMs: 1_000 });
    getOrCreateUser(ctx, 'hatcher', 'Private name');
    const egg = ctx.db.insert(schema.eggs).values({
      userId: 'hatcher', source: 'breeding', speciesId: 'triceratops', viaTrade: true,
      rarity: 'common', obtainedAt: 1, incubationStartedAt: 2, hatchesAt: 10,
    }).returning().get();
    const result = hatchEgg(ctx, 'hatcher', egg.id);
    expect(receipts(ctx)).toEqual([{ id: 1, eggId: egg.id, dinoId: result.dinoId, userId: 'hatcher',
      speciesId: 'triceratops', source: 'breeding', viaTrade: true, hatchedAt: 1_000 }]);
  });

  it('keeps evidence with the hatcher when a dinosaur changes hands', () => {
    const { ctx, ids } = tradedPair();
    const dino = hatchEgg(ctx, 'recipient', ids[1]);
    ctx.db.update(schema.users).set({ parkRating: TRADE_MIN_RATING }).run();
    const empty = { cash: 0, foods: {}, eggIds: [], dinoIds: [] };
    const deal = createTrade(ctx, 'recipient', 'sender', { ...empty, dinoIds: [dino.dinoId] }, empty);
    acceptTrade(ctx, 'sender', deal.id);
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, dino.dinoId)).get()?.userId).toBe('sender');
    expect(receipts(ctx)).toMatchObject([{ userId: 'recipient', eggId: ids[1], dinoId: dino.dinoId }]);
    adminReset(ctx, 'sender');
    expect(receipts(ctx)).toHaveLength(1);
  });
});
