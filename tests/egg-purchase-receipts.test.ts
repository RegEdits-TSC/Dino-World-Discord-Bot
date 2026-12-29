import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { fakeButton, fakeCommand, makeCtx, testRegistry } from './harness.js';
import { createDb, schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { readStat } from '../src/core/stats.js';
import { MYTHIC_UNLOCK_RATING } from '../src/data/progression.js';
import { MYTHIC_SHARD_COST } from '../src/data/sell.js';
import { getOrCreateUser, openParkFromHub } from '../src/modules/park/service.js';
import { protectPausedHubVisit } from '../src/modules/daily/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { buyEgg, eggPriceAt } from '../src/modules/shop/service.js';

const nowMs = 17 * 86_400_000;
type TestCtx = ReturnType<typeof makeCtx>;

async function card(ctx: TestCtx, kind: 'shop' | 'mythic') {
  const opener = kind === 'shop'
    ? fakeButton({ customId: 'shop:again:u1:common', user: 'u1' })
    : fakeCommand({ name: 'mythic', user: 'u1', options: { species: 'indominus' } });
  await routeInteraction(ctx, testRegistry, opener.asInteraction());
  const payload = opener.replies[0] as { components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
  return payload.components[0].toJSON().components[0].custom_id;
}

describe('direct Shop order identity', () => {
  const t = 13 * 86_400_000;
  const setup = (ctx: TestCtx) => {
    openParkFromHub(ctx, 'u1', 'Reg', t);
    ctx.db.update(schema.users).set({ cash: 5000 }).run();
  };
  function command(id: string, issued = t + 10) {
    return fakeCommand({ name: 'shop', sub: 'egg', user: 'u1', interactionId: id,
      createdTimestamp: issued, options: { rarity: 'common' } });
  }
  async function send(ctx: TestCtx, action: ReturnType<typeof command> | ReturnType<typeof fakeButton>) {
    await routeInteraction(ctx, testRegistry, action.asInteraction(), dailyRouterHooks);
    return action.replies[0] as { content?: string; flags?: number; components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
  }
  function control(card: Awaited<ReturnType<typeof send>>) {
    expect(card.flags).toBe(MessageFlags.Ephemeral);
    const id = card.components[0].toJSON().components[0].custom_id;
    expect(id.length).toBeLessThanOrEqual(100);
    return id;
  }
  function totals(ctx: TestCtx) {
    return [ctx.db.select().from(schema.users).get()?.cash, ctx.db.select().from(schema.eggs).all().length,
      readStat(ctx, 'u1', 'shop_purchases')];
  }

  it('keeps one payment through a lost reply, concurrent delivery and restart, then permits a distinct order', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'dw-direct-egg-'));
    const file = join(scratch, 'synthetic.db');
    let ctx = makeCtx({ nowMs: t, db: createDb(file) });
    try {
      setup(ctx);
      const first = command('one');
      vi.spyOn(first.asChatInput(), 'reply').mockRejectedValueOnce(new Error('lost'));
      const [fallback, duplicate] = await Promise.all([send(ctx, first), send(ctx, command('one'))]);
      for (const reply of [fallback, duplicate]) {
        expect(reply.flags).toBe(MessageFlags.Ephemeral);
        expect(reply.content).toContain('egg #1');
      }
      expect(totals(ctx)).toEqual([4600, 1, 1]);
      ctx.db.$client.close();
      ctx = makeCtx({ nowMs: t, db: createDb(file) });
      const before = ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
      expect((await send(ctx, command('one'))).content).toContain('already used');
      expect(ctx.db.$client.prepare('SELECT total_changes()').pluck().get()).toBe(before);
      expect(totals(ctx)).toEqual([4600, 1, 1]);
      await send(ctx, command('two', t + 11));
      expect(totals(ctx)).toEqual([4200, 2, 2]);
    } finally {
      ctx.db.$client.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.each(['reset', 'delete'])('keeps a delayed paid or unprocessed command out of a replacement park after %s', async action => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      await send(ctx, command('one'));
      ctx.setNow(t + 20);
      if (action === 'reset') adminReset(ctx, 'u1');
      else resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true);
      for (const id of ['one', 'undelivered']) await send(ctx, command(id));
      expect(totals(ctx)).toEqual([action === 'reset' ? 500 : undefined, 0, 0]);
      const quote = control(await send(ctx, command('fresh', t + 30)));
      expect(totals(ctx)).toEqual([action === 'reset' ? 500 : undefined, 0, 0]);
      openParkFromHub(ctx, 'u1', 'Reg', t + 25);
      await send(ctx, command('fresh', t + 30));
      await send(ctx, command('one'));
      expect(totals(ctx)).toEqual([500, 0, 0]);
      if (action === 'delete') {
        await send(ctx, fakeButton({ customId: quote, user: 'u1' }));
        expect(totals(ctx)).toEqual([500, 0, 0]);
      }
      await send(ctx, command('new', t + 31));
      expect(totals(ctx)).toEqual([100, 1, 1]);
    } finally { ctx.db.$client.close(); }
  });

  it('expires a previously paid command when deletion was issued earlier but committed later', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      const token = beginDeletion(ctx, 'u1')!;
      await send(ctx, command('late'));
      expect(totals(ctx)).toEqual([4600, 1, 1]);
      resolveDeletion(ctx, 'u1', token, true, t + 5);
      expect((await send(ctx, command('late'))).content).toContain('expired');
      expect(totals(ctx)).toEqual([undefined, 0, 0]);
    } finally { ctx.db.$client.close(); }
  });

  it('never renews a deleted purchase after a new park opens behind the Discord clock', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      await send(ctx, command('deleted'));
      resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true, t + 5);
      getOrCreateUser(ctx, 'u1', 'Again');
      const copy = await send(ctx, command('deleted'));
      expect(copy.components).toBeUndefined();
      expect(copy.content).toContain('expired');
      expect(totals(ctx)).toEqual([500, 0, 0]);
    } finally { ctx.db.$client.close(); }
  });

  it('expires first delivery between a deletion request and its later application', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      const token = beginDeletion(ctx, 'u1')!;
      ctx.setNow(t + 20);
      resolveDeletion(ctx, 'u1', token, true, t + 5);
      const delayed = await send(ctx, command('unseen'));
      expect(delayed.components).toBeUndefined();
      expect(delayed.content).toContain('expired');
      expect(totals(ctx)).toEqual([undefined, 0, 0]);
      control(await send(ctx, command('fresh', t + 21)));
    } finally { ctx.db.$client.close(); }
  });

  it('expires copies of pre-upgrade storage cards while still recovering an actual receipt', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      const park = parkControlKey(ctx, 'u1')!;
      const customId = `shop:waitbuy:u1:common:400:${park}`;
      const paid = buyEgg(ctx, 'u1', 'common', { messageId: 'paid', price: 400, park, storage: true });
      ctx.db.update(schema.foodOrderClock).set({ eggReleaseAt: t }).run();
      for (const messageId of ['old-a', 'old-b', 'paid']) {
        const button = fakeButton({ customId, user: 'u1', messageId });
        Object.defineProperty((button.asInteraction() as ButtonInteraction).message, 'createdTimestamp', { value: t });
        const result = await send(ctx, button);
        expect(result.content).toContain(messageId === 'paid' ? 'already used for egg #' + paid.id : 'expired');
      }
      expect(totals(ctx)).toEqual([4600, 1, 1]);
    } finally { ctx.db.$client.close(); }
  });

  it('rejects a command issued after the reset marker but before reset completion', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      const during = { ...ctx, now: () => ctx.db.$client.prepare("SELECT id FROM tx_log WHERE reason='admin:reset'").get()
        ? t + 20 : t };
      adminReset(during, 'u1', t + 5);
      const result = await send(ctx, command('during'));
      expect(result.content).toContain('expired');
      expect(result.components).toBeUndefined();
      expect(totals(ctx)).toEqual([500, 0, 0]);
      control(await send(ctx, command('later', t + 21)));
    } finally { ctx.db.$client.close(); }
  });

  it('recovers the same private storage order after another park resets', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      getOrCreateUser(ctx, 'other', 'Other');
      ctx.db.insert(schema.eggs).values({ userId: 'u1', rarity: 'common', source: 'admin', obtainedAt: t,
        incubationStartedAt: t, hatchesAt: t + 1 }).run();
      const first = control(await send(ctx, command('recover')));
      ctx.setNow(t + 12);
      adminReset(ctx, 'other');
      const recovered = control(await send(ctx, command('recover')));
      expect(recovered).toBe(first);
      for (const messageId of ['first', 'copy']) await send(ctx, fakeButton({ customId: recovered, user: 'u1', messageId }));
      expect(totals(ctx)).toEqual([4600, 2, 1]);
    } finally { ctx.db.$client.close(); }
  });

  it('skips progress hooks on a storage shortfall in an existing park', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      ctx.db.update(schema.users).set({ cash: 100, displayName: 'Keeper' }).run();
      ctx.db.insert(schema.eggs).values({ userId: 'u1', rarity: 'common', source: 'admin', obtainedAt: t,
        incubationStartedAt: t, hatchesAt: t + 1 }).run();
      const customId = control(await send(ctx, command('poor')));
      ctx.config.modules.daily = true;
      const click = fakeButton({ customId, user: 'u1' });
      const postDispatch = vi.fn();
      const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
      const before = writes();
      await routeInteraction(ctx, testRegistry, click.asInteraction(), { preDispatch: dailyRouterHooks.preDispatch, postDispatch });
      expect(click.replies[0]).toMatchObject({ content: expect.stringContaining('Not enough') });
      expect(postDispatch).not.toHaveBeenCalled();
      expect(writes()).toBe(before);
      expect(ctx.db.select().from(schema.users).get()?.displayName).toBe('Keeper');
    } finally { ctx.db.$client.close(); }
  });

  it('retires even a clock-refused order when deletion runs behind Discord time', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      Object.assign(ctx.config.modules, { daily: false, hub: true });
      protectPausedHubVisit(ctx, 'u1', t + 86_400_000);
      expect(ctx.db.select().from(schema.dailyQuests).get()?.dayKey).toBe('1970-01-15');
      expect((await send(ctx, command('clock'))).content).toContain('No charge');
      resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true, t + 5);
      expect((await send(ctx, command('clock'))).content).toContain('expired');
      expect(totals(ctx)).toEqual([undefined, 0, 0]);
    } finally { ctx.db.$client.close(); }
  });

  it('can recover an unverified storage quote after a later qualifying park action', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      getOrCreateUser(ctx, 'u1', 'Reg');
      ctx.db.insert(schema.eggs).values({ userId: 'u1', rarity: 'common', source: 'admin', obtainedAt: t,
        incubationStartedAt: t, hatchesAt: t + 1 }).run();
      const original = control(await send(ctx, command('held')));
      ctx.economy.apply('u1', { cash: -10 }, 'build:test', t + 12);
      expect(control(await send(ctx, command('held')))).toBe(original);
      openParkFromHub(ctx, 'u1', 'Reg', t + 20);
      // The Hub is a hard cutoff for old commands. The actual private
      // button still identifies this specific order and the current park.
      expect((await send(ctx, command('held'))).content).toContain('expired');
      expect(totals(ctx)).toEqual([490, 1, 0]);
      await send(ctx, fakeButton({ customId: original, user: 'u1' }));
      expect(totals(ctx)).toEqual([90, 2, 1]);
    } finally { ctx.db.$client.close(); }
  });

  it('keeps distinct verified purchases one step for tied and reversed Discord times', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      for (const [id, issued] of [['a', t + 20], ['b', t + 20], ['c', t + 10]] as const) {
        expect(await send(ctx, command(id, issued))).toHaveProperty('embeds');
      }
      expect(totals(ctx)).toEqual([3800, 3, 3]);
      for (const id of ['a', 'b', 'c']) await send(ctx, command(id, id === 'c' ? t + 10 : t + 20));
      expect(totals(ctx)).toEqual([3800, 3, 3]);
    } finally { ctx.db.$client.close(); }
  });

  it('retires a command rejected by the Hub opening time before a delayed deletion', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      openParkFromHub(ctx, 'u1', 'Reg', t + 20);
      expect((await send(ctx, command('old-hub'))).content).toContain('expired');
      expect((await send(ctx, command('old-hub'))).content).toContain('expired');
      resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true, t + 5);
      expect((await send(ctx, command('old-hub'))).content).toContain('expired');
      expect(totals(ctx)).toEqual([undefined, 0, 0]);
    } finally { ctx.db.$client.close(); }
  });

  it('quotes a command issued before the first qualifying build even on its first delivery', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      getOrCreateUser(ctx, 'u1', 'Reg');
      ctx.economy.apply('u1', { cash: -10 }, 'build:test', t + 12);
      ctx.setNow(t + 13);
      expect(control(await send(ctx, command('building')))).toMatch(/^shop:buy:/);
      expect(totals(ctx)).toEqual([490, 0, 0]);
    } finally { ctx.db.$client.close(); }
  });

  it('cannot promote a pre-Hub command through a saved-date refusal', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      openParkFromHub(ctx, 'u1', 'Reg', t + 20);
      Object.assign(ctx.config.modules, { daily: false, hub: true });
      protectPausedHubVisit(ctx, 'u1', t + 86_400_000);
      expect(ctx.db.select().from(schema.dailyQuests).get()?.dayKey).toBe('1970-01-15');
      const blocked = await send(ctx, command('late-hub'));
      expect(blocked.components).toBeUndefined();
      ctx.setNow(t + 86_400_000);
      const later = fakeCommand({ name: 'shop', sub: 'egg', user: 'u1', interactionId: 'later',
        createdTimestamp: t + 86_400_010, options: { rarity: 'legendary' } });
      expect((await send(ctx, later)).content).toContain('rotation');
      const replay = await send(ctx, command('late-hub'));
      expect(replay.components).toBeUndefined();
      expect(replay.content).toContain('expired');
      expect(totals(ctx)).toEqual([500, 0, 0]);
    } finally { ctx.db.$client.close(); }
  });

  it('keeps progress setup on a fresh verified rotation refusal only', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      ctx.config.modules.daily = true;
      const postDispatch = vi.fn();
      for (let attempt = 0; attempt < 2; attempt++) {
        const cmd = fakeCommand({ name: 'shop', sub: 'egg', user: 'u1', interactionId: 'unavailable',
          createdTimestamp: t + 10, options: { rarity: 'legendary' } });
        await routeInteraction(ctx, testRegistry, cmd.asInteraction(), { preDispatch: dailyRouterHooks.preDispatch, postDispatch });
        expect(cmd.replies[0]).toMatchObject({ content: expect.stringContaining('rotation') });
        expect(postDispatch).toHaveBeenCalledTimes(1);
        expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(1);
        expect(totals(ctx)).toEqual([5000, 0, 0]);
      }
    } finally { ctx.db.$client.close(); }
  });

  it('does not reissue anonymous quotes when an earlier removal commits later', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      getOrCreateUser(ctx, 'other', 'Other');
      const id = control(await send(ctx, command('pending')));
      adminReset(ctx, 'other', t + 5);
      const copy = await send(ctx, command('pending'));
      expect(copy.content).toContain('expired');
      expect((await send(ctx, fakeButton({ customId: id, user: 'u1' }))).content).toContain('expired');
      expect(ctx.db.select().from(schema.users).all()).toHaveLength(1);
      control(await send(ctx, command('fresh', t + 11)));
    } finally { ctx.db.$client.close(); }
  });

  it('invalidates an anonymous first quote through creation and deletion even with a tied removal clock', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      const remove = () => resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true);
      remove();
      const id = control(await send(ctx, command('first')));
      getOrCreateUser(ctx, 'u1', 'Reg');
      remove();
      const reply = await send(ctx, fakeButton({ customId: id, user: 'u1' }));
      expect(reply.content).toContain('expired');
      expect(totals(ctx)).toEqual([undefined, 0, 0]);
    } finally { ctx.db.$client.close(); }
  });

  it('requires the private owner click and shares one payment across multiple copies of a first quote', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      const first = control(await send(ctx, command('private')));
      const again = control(await send(ctx, command('private')));
      for (const opts of [{ user: 'u2' }, { user: 'u1', ephemeral: false }, { user: 'u1', componentIds: [] }]) {
        await send(ctx, fakeButton({ customId: first, ...opts }));
      }
      expect(totals(ctx)).toEqual([undefined, 0, 0]);
      await send(ctx, fakeButton({ customId: first, messageId: 'a', user: 'u1' }));
      expect((await send(ctx, fakeButton({ customId: again, messageId: 'b', user: 'u1' }))).content).toContain('already used');
      await send(ctx, command('private'));
      expect(totals(ctx)).toEqual([100, 1, 1]);
    } finally { ctx.db.$client.close(); }
  });

  it('requires review before the first charge without a Hub visit, then recognizes the confirmed park', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      getOrCreateUser(ctx, 'u1', 'Reg');
      ctx.db.update(schema.users).set({ cash: 5000 }).run();
      ctx.setNow(t + 1); // a distinct writer time after park creation
      const id = control(await send(ctx, command('no-hub')));
      expect(totals(ctx)).toEqual([5000, 0, 0]);
      await send(ctx, fakeButton({ customId: id, user: 'u1' }));
      await send(ctx, command('established', t + 11));
      expect(totals(ctx)).toEqual([4200, 2, 2]);
    } finally { ctx.db.$client.close(); }
  });

  it('requires storage consent if the last slot fills and expires both copies across a reset', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      getOrCreateUser(ctx, 'u1', 'Reg');
      const id = control(await send(ctx, command('pending')));
      ctx.db.insert(schema.eggs).values({ userId: 'u1', rarity: 'common', source: 'admin', obtainedAt: t,
        incubationStartedAt: t, hatchesAt: t + 1 }).run();
      const converted = await send(ctx, fakeButton({ customId: id, user: 'u1' }));
      const storage = converted.components[0].toJSON().components[0].custom_id;
      expect(storage).toMatch(/^shop:waitbuy:/);
      expect(storage.split(':').at(-1)).toBe(id.split(':').at(-1));
      expect(totals(ctx)).toEqual([500, 1, 0]);
      adminReset(ctx, 'u1');
      for (const customId of [id, storage]) await send(ctx, fakeButton({ customId, user: 'u1' }));
      expect(totals(ctx)).toEqual([500, 0, 0]);
    } finally { ctx.db.$client.close(); }
  });

  it('rolls back the first park and payment if the new receipt cannot be linked', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      const id = control(await send(ctx, command('atomic')));
      ctx.db.$client.exec("CREATE TRIGGER fail_link BEFORE UPDATE OF purchase_message_id ON tx_log BEGIN SELECT RAISE(ABORT, 'synthetic'); END");
      await send(ctx, fakeButton({ customId: id, user: 'u1' }));
      expect(totals(ctx)).toEqual([undefined, 0, 0]);
      expect(ctx.db.select().from(schema.txLog).all()).toEqual([]);
      ctx.db.$client.exec('DROP TRIGGER fail_link');
      await send(ctx, fakeButton({ customId: id, user: 'u1' }));
      expect(totals(ctx)).toEqual([100, 1, 1]);
    } finally { ctx.db.$client.close(); }
  });

  it('never promotes an unspent storage quote to an automatic charge after a slot opens', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      setup(ctx);
      ctx.db.insert(schema.eggs).values({ userId: 'u1', rarity: 'common', source: 'admin', obtainedAt: t,
        incubationStartedAt: t, hatchesAt: t + 1 }).run();
      const storage = control(await send(ctx, command('full')));
      ctx.db.delete(schema.eggs).run();
      const free = control(await send(ctx, command('full')));
      expect(totals(ctx)).toEqual([5000, 0, 0]);
      await send(ctx, fakeButton({ customId: storage, user: 'u1', messageId: 'old' }));
      await send(ctx, fakeButton({ customId: free, user: 'u1', messageId: 'new' }));
      expect(totals(ctx)).toEqual([4600, 1, 1]);
    } finally { ctx.db.$client.close(); }
  });

  it('keeps a shortfall from turning into a later automatic charge and rechecks price before opening a park', async () => {
    const ctx = makeCtx({ nowMs: t });
    try {
      const id = control(await send(ctx, command('first')));
      ctx.setNow(nowMs);
      const changed = await send(ctx, fakeButton({ customId: id, user: 'u1' }));
      expect(changed.content).toContain('offer changed');
      expect(totals(ctx)).toEqual([undefined, 0, 0]);
      ctx.setNow(t);
      setup(ctx);
      ctx.db.update(schema.users).set({ cash: 100 }).run();
      expect((await send(ctx, command('poor', t + 20))).content).toContain('Not enough');
      ctx.db.update(schema.users).set({ cash: 500 }).run();
      control(await send(ctx, command('poor', t + 20)));
      expect(totals(ctx)).toEqual([500, 0, 0]);
    } finally { ctx.db.$client.close(); }
  });
});

describe('full-incubator shop warning', () => {
  function park() {
    const ctx = makeCtx({ nowMs });
    ctx.config.modules.hatchery = true;
    for (const id of ['u1', 'u2']) openParkFromHub(ctx, id, id, nowMs);
    ctx.db.update(schema.users).set({ cash: 5000 }).run();
    const egg = { userId: 'u1', rarity: 'common', source: 'admin', obtainedAt: 0 } as const;
    ctx.db.insert(schema.eggs).values([
      { ...egg, incubationStartedAt: 0, hatchesAt: nowMs }, egg, egg, { ...egg, userId: 'u2' },
    ]).run();
    return ctx;
  }

  async function order(ctx: TestCtx, user = 'u1') {
    const cmd = fakeCommand({ name: 'shop', sub: 'egg', user, options: { rarity: 'common' } });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction());
    return cmd.replies[0] as { flags?: number; content: string; components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
  }

  it('records only the direct request time on a full incubator, without progress hooks', async () => {
    const ctx = park();
    try {
      ctx.config.modules.daily = true;
      ctx.db.update(schema.users).set({ displayName: 'Original name' }).run();
      for (const open of [
        fakeCommand({ name: 'shop', sub: 'egg', user: 'u1', options: { rarity: 'common' } }),
        fakeButton({ customId: 'shop:again:u1:common', user: 'u1' }),
      ]) {
        const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
        const before = changes();
        await routeInteraction(ctx, testRegistry, open.asInteraction(), dailyRouterHooks);
        expect(open.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral,
          content: expect.stringContaining('Eggs already waiting: **2**') });
        expect((open.replies[0] as { content: string }).content).toContain('**500** cash');
        expect(changes()).toBe(Number(before) + (open.asInteraction().isChatInputCommand() ? 1 : 0));
        expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get())
          .toMatchObject({ displayName: 'Original name', cash: 5000, eggOrdersAfter: expect.any(Number) });
        expect(ctx.db.select().from(schema.seasonProgress).all()).toEqual([]);
      }
    } finally { ctx.db.$client.close(); }
  });

  it('privately quotes the real price and own waiting stock without spending, then pays once', async () => {
    const ctx = park();
    try {
      const quote = await order(ctx);
      expect(quote.flags).toBe(MessageFlags.Ephemeral);
      expect(quote.content).toContain('Eggs already waiting: **2**');
      expect(quote.content).toContain('**500** cash');
      expect(quote.content).toContain('Dismiss this message to cancel');
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
      expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(4);
      expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(0);
      const customId = quote.components[0].toJSON().components[0].custom_id;
      const wrong = fakeButton({ customId, user: 'u2' });
      await routeInteraction(ctx, testRegistry, wrong.asInteraction());
      expect(wrong.replies[0]).toMatchObject({ content: 'That is not your purchase.', flags: MessageFlags.Ephemeral });
      const clicks = [1, 2].map(() => fakeButton({ customId, user: 'u1', messageId: 'full-card' }));
      await Promise.all(clicks.map(b => routeInteraction(ctx, testRegistry, b.asInteraction())));
      expect(clicks[0].replies[0]).toMatchObject({ content: expect.stringContaining('Find it in `/eggs`'), components: [] });
      expect(clicks[1].replies[0]).toMatchObject({ content: expect.stringContaining('already used'), flags: MessageFlags.Ephemeral });
      expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()?.cash).toBe(4500);
      expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(5);
      expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(1);
    } finally { ctx.db.$client.close(); }
  });

  it('keeps the first purchase private and one step with a free slot, including a lab upgrade', async () => {
    const ctx = park();
    try {
      expect((await order(ctx, 'u2')).flags).toBe(MessageFlags.Ephemeral);
      ctx.db.insert(schema.lots).values({ userId: 'u1', type: 'facility', kind: 'hatchery_lab', name: 'Lab', level: 2 }).run();
      expect((await order(ctx)).flags).toBe(MessageFlags.Ephemeral);
      expect(ctx.db.select().from(schema.users).all().map(p => p.cash)).toEqual([4500, 4500]);
    } finally { ctx.db.$client.close(); }
  });

  it('re-quotes the same private order if the last slot fills before Buy another is confirmed', async () => {
    const ctx = park();
    try {
      ctx.config.modules.daily = true;
      const ordinary = fakeButton({ customId: 'shop:again:u2:common', user: 'u2' });
      await routeInteraction(ctx, testRegistry, ordinary.asInteraction(), dailyRouterHooks);
      type Card = { content: string; components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
      const button = (reply: unknown) => (reply as Card).components[0].toJSON().components[0].custom_id;
      const firstId = button(ordinary.replies[0]);
      ctx.db.update(schema.eggs).set({ incubationStartedAt: nowMs, hatchesAt: nowMs + 900000 })
        .where(eq(schema.eggs.userId, 'u2')).run();
      const click = (customId: string) => fakeButton({ customId, user: 'u2', messageId: 'same-price-card' });
      const first = click(firstId);
      const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
      const before = changes();
      await routeInteraction(ctx, testRegistry, first.asInteraction(), dailyRouterHooks);
      expect(first.replyKinds).toEqual(['update']);
      expect((first.replies[0] as Card).content).toContain('Eggs already waiting: **0**');
      expect(changes()).toBe(before);
      const storage = click(button(first.replies[0]));
      await routeInteraction(ctx, testRegistry, storage.asInteraction(), dailyRouterHooks);
      expect((storage.replies[0] as Card).content).toContain('Bought **common** egg');
      const legacy = click('shop:buy:u2:common:500');
      await routeInteraction(ctx, testRegistry, legacy.asInteraction(), dailyRouterHooks);
      expect((legacy.replies[0] as Card).content).toContain('already used');
      const delayed = click(firstId);
      await routeInteraction(ctx, testRegistry, delayed.asInteraction(), dailyRouterHooks);
      expect((delayed.replies[0] as Card).content).toContain('already used');
      expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u2')).get()?.cash).toBe(4500);
      expect(readStat(ctx, 'u2', 'shop_purchases')).toBe(1);
    } finally { ctx.db.$client.close(); }
  });

  it('rejects both pending controls after reset before either is paid', async () => {
    const ctx = park();
    try {
      const open = fakeButton({ customId: 'shop:again:u2:common', user: 'u2' });
      await routeInteraction(ctx, testRegistry, open.asInteraction());
      const id = (b: ReturnType<typeof fakeButton>) => (b.replies[0] as {
        components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }>;
      }).components[0].toJSON().components[0].custom_id;
      const original = id(open);
      const click = (customId: string) => fakeButton({ customId, user: 'u2', messageId: 'reset-price-card' });
      ctx.db.update(schema.eggs).set({ incubationStartedAt: nowMs, hatchesAt: nowMs + 900000 })
        .where(eq(schema.eggs.userId, 'u2')).run();
      const converted = click(original);
      await routeInteraction(ctx, testRegistry, converted.asInteraction());
      adminReset(ctx, 'u2');
      ctx.db.update(schema.users).set({ cash: 5000 }).where(eq(schema.users.discordId, 'u2')).run();
      for (const customId of [original, id(converted), 'shop:buy:u2:common:500']) {
        const stale = click(customId);
        await routeInteraction(ctx, testRegistry, stale.asInteraction(), dailyRouterHooks);
        expect(stale.replies[0]).toMatchObject({ content: expect.stringContaining('fresh quote'), flags: MessageFlags.Ephemeral });
      }
      expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u2')).get()?.cash).toBe(5000);
    } finally { ctx.db.$client.close(); }
  });

  it('rechecks the quote after a price change or park reset', async () => {
    const ctx = park();
    try {
      const quote = await order(ctx);
      const customId = quote.components[0].toJSON().components[0].custom_id;
      ctx.setNow(nowMs + 86_400_000);
      const changed = fakeButton({ customId, user: 'u1' });
      await routeInteraction(ctx, testRegistry, changed.asInteraction());
      expect(changed.replies[0]).toMatchObject({ content: expect.stringContaining('625 cash now'), flags: MessageFlags.Ephemeral });
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
      adminReset(ctx, 'u1');
      const stale = fakeButton({ customId, user: 'u1' });
      await routeInteraction(ctx, testRegistry, stale.asInteraction());
      expect(stale.replies[0]).toMatchObject({ content: expect.stringContaining('earlier park'), flags: MessageFlags.Ephemeral });
      expect(ctx.db.select().from(schema.txLog).where(eq(schema.txLog.reason, 'shop-egg:common')).all()).toHaveLength(0);
    } finally { ctx.db.$client.close(); }
  });
});

it.each(['shop', 'mythic'] as const)('rejects %s when a reset intervenes just before the purchase lock', async kind => {
  const ctx = makeCtx({ nowMs });
  try {
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.db.update(schema.users).set({ ratingHighWater: MYTHIC_UNLOCK_RATING, cash: 5000, shards: 2000 }).run();
    const customId = await card(ctx, kind);
    const b = fakeButton({ customId, user: 'u1' });
    const click = b.asInteraction() as ButtonInteraction;
    // The handler reads the message ID after router validation but before taking the lock.
    const reset = vi.fn(() => { adminReset(ctx, 'u1'); return 'interrupted-order'; });
    Object.defineProperty(click.message, 'id', { get: reset });
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    await routeInteraction(ctx, testRegistry, click, hooks);
    expect(reset).toHaveBeenCalledOnce();
    expect(b.replies[0]).toMatchObject({ content: expect.stringContaining('earlier park'), flags: MessageFlags.Ephemeral });
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
    expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(0);
  } finally { ctx.db.$client.close(); }
});

describe('egg orders behind a saved park date', () => {
  // Both days offer a common egg for $400. Price changes cannot mask an early charge.
  const boundary = 13 * 86_400_000;
  function park() {
    const ctx = makeCtx({ nowMs: boundary });
    Object.assign(ctx.config.modules, { shop: true, hatchery: true, hub: true, daily: false });
    openParkFromHub(ctx, 'u1', 'Reg', boundary);
    ctx.db.update(schema.users).set({ ratingHighWater: MYTHIC_UNLOCK_RATING, cash: 5000, shards: 2000 }).run();
    return ctx;
  }

  const writes = (ctx: TestCtx) => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
  const refusal = { flags: MessageFlags.Ephemeral, content: expect.stringContaining('No charge') };

  it.each(['shop', 'storage', 'mythic'] as const)('waits during a pause, then pays once and keeps the %s receipt readable', async kind => {
    const ctx = park();
    try {
      if (kind === 'storage') ctx.db.insert(schema.eggs).values({
        userId: 'u1', rarity: 'common', source: 'admin', obtainedAt: 0, incubationStartedAt: 0, hatchesAt: boundary + 1,
      }).run();
      expect(eggPriceAt('common', boundary - 1)).toBe(eggPriceAt('common', boundary));
      const customId = await card(ctx, kind === 'mythic' ? 'mythic' : 'shop');
      if (kind === 'storage') expect(customId).toMatch(/^shop:waitbuy:/);
      const click = async () => {
        const btn = fakeButton({ customId, user: 'u1', guild: 'g', messageId: 'same-order', ephemeral: true });
        await routeInteraction(ctx, testRegistry, btn.asInteraction());
        return btn;
      };
      protectPausedHubVisit(ctx, 'u1', boundary);
      ctx.setNow(boundary - 1);
      const before = writes(ctx);
      expect((await click()).replies[0]).toMatchObject(refusal);
      expect(writes(ctx)).toBe(before);
      ctx.setNow(boundary);
      expect((await click()).replyKinds).toEqual(['update']);
      const [egg] = ctx.db.select().from(schema.eggs).where(eq(schema.eggs.source, 'shop')).all();
      expect(ctx.db.select().from(schema.users).get()).toMatchObject({
        cash: kind === 'mythic' ? 5000 : 5000 - eggPriceAt('common', boundary),
        shards: kind === 'mythic' ? 2000 - MYTHIC_SHARD_COST : 2000,
        lastShopCreditDay: null,
      });
      expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(1);
      expect(readStat(ctx, 'u1', 'shop_season_credits')).toBe(0);
      ctx.setNow(boundary - 1);
      const paid = writes(ctx);
      expect((await click()).replies[0]).toMatchObject({
        flags: MessageFlags.Ephemeral, content: expect.stringContaining(`already used for egg #${egg.id}`),
      });
      expect(writes(ctx)).toBe(paid);
    } finally { ctx.db.$client.close(); }
  });

  it.each(['success', 'shortfall', 'setup failure'])('keeps first-park setup atomic for a direct order, %s', async scenario => {
    const ctx = makeCtx({ nowMs: boundary });
    try {
      Object.assign(ctx.config.modules, { daily: true, shop: true });
      if (scenario === 'setup failure') {
        ctx.db.$client.exec("CREATE TRIGGER fail_setup BEFORE INSERT ON season_progress BEGIN SELECT RAISE(ABORT, 'fixture'); END");
      }
      const rarity = scenario === 'shortfall' ? 'uncommon' : 'common';
      const cmd = fakeCommand({ name: 'shop', sub: 'egg', user: 'new', guild: 'g', options: { rarity } });
      const postDispatch = vi.fn();
      await routeInteraction(ctx, testRegistry, cmd.asInteraction(), { preDispatch: dailyRouterHooks.preDispatch, postDispatch });
      expect(postDispatch).not.toHaveBeenCalled();
      expect(ctx.db.select().from(schema.users).all()).toEqual([]);
      expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('Open your park') });
      const card = cmd.replies[0] as { components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
      const confirm = fakeButton({ customId: card.components[0].toJSON().components[0].custom_id, user: 'new' });
      await routeInteraction(ctx, testRegistry, confirm.asInteraction(), { preDispatch: dailyRouterHooks.preDispatch, postDispatch });
      const created = scenario !== 'setup failure';
      if (created) {
        expect(postDispatch).toHaveBeenCalledExactlyOnceWith(expect.anything(), confirm.asInteraction(),
          { prefix: 'shop', park: parkControlKey(ctx, 'new')! });
      } else expect(postDispatch).not.toHaveBeenCalled();
      const bought = scenario === 'success';
      expect(ctx.db.select().from(schema.users).all()).toHaveLength(created ? 1 : 0);
      expect(ctx.db.select().from(schema.foodInventory).all().length > 0).toBe(created);
      expect(ctx.db.select().from(schema.seasonProgress).all()).toHaveLength(created ? 1 : 0);
      expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(bought ? 1 : 0);
      expect(readStat(ctx, 'new', 'shop_season_credits')).toBe(bought ? 1 : 0);
      if (scenario === 'shortfall') expect(confirm.replies[0]).toMatchObject({ content: expect.stringContaining('Not enough cash') });
    } finally { ctx.db.$client.close(); }
  });

  it('uses the date under the writer lock before preparing the direct buyer', async () => {
    const ctx = park();
    try {
      protectPausedHubVisit(ctx, 'u1', boundary);
      ctx.config.modules.daily = true;
      const before = writes(ctx);
      // The clock moves back across midnight by the time the payment writer is acquired.
      const request = { ...ctx, now: () => ctx.db.$client.inTransaction ? boundary - 1 : boundary };
      const cmd = fakeCommand({ name: 'shop', sub: 'egg', user: 'u1', guild: 'g', options: { rarity: 'common' } });
      await routeInteraction(request, testRegistry, cmd.asInteraction(), dailyRouterHooks);
      expect(cmd.replies[0]).toMatchObject(refusal);
      expect(writes(ctx)).toBe(Number(before) + 1);
      expect(ctx.db.select().from(schema.users).get()).toMatchObject({
        eggReviewThrough: cmd.asInteraction().createdTimestamp, displayName: 'Reg', cash: 5000,
      });
      expect(ctx.db.select().from(schema.seasonProgress).all()).toEqual([]);
    } finally { ctx.db.$client.close(); }
  });

  it('keeps an older paid Shop card readable only until the park resets', async () => {
    const ctx = park();
    try {
      const customId = await card(ctx, 'shop');
      const messageId = 'old-shop-receipt';
      const paid = fakeButton({ customId, messageId, user: 'u1' });
      await routeInteraction(ctx, testRegistry, paid.asInteraction());
      const old = async () => {
        const button = fakeButton({ customId: customId.split(':').slice(0, 5).join(':'), messageId, user: 'u1' });
        await routeInteraction(ctx, testRegistry, button.asInteraction());
        return button.replies[0];
      };
      expect(await old()).toMatchObject({ content: expect.stringContaining('already used for egg #') });
      adminReset(ctx, 'u1');
      const before = writes(ctx);
      expect(await old()).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('earlier park') });
      expect(writes(ctx)).toBe(before);
    } finally { ctx.db.$client.close(); }
  });

  it.each([true, false])('checks a direct /shop egg order before gameplay writes, Daily enabled = %s', async daily => {
    const ctx = park();
    try {
      ctx.config.modules.daily = true;
      dailyRouterHooks.preDispatch!(ctx, 'u1');
      ctx.config.modules.daily = daily;
      const order = async () => {
        const cmd = fakeCommand({ name: 'shop', sub: 'egg', user: 'u1', guild: 'g', options: { rarity: 'common' } });
        await routeInteraction(ctx, testRegistry, cmd.asInteraction(), daily ? dailyRouterHooks : undefined);
        return cmd.replies[0];
      };
      ctx.setNow(boundary - 1);
      const before = writes(ctx);
      const user = ctx.db.select().from(schema.users).get()!;
      expect(await order()).toMatchObject(refusal);
      expect(writes(ctx)).toBe(Number(before) + 1);
      expect(ctx.db.select().from(schema.users).get()).toEqual({
        ...user, eggOrdersAfter: expect.any(Number), eggReviewThrough: expect.any(Number),
      });
      expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(0);
      ctx.setNow(boundary);
      expect(await order()).toHaveProperty('embeds');
      expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(1);
      expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(1);
      expect(readStat(ctx, 'u1', 'shop_season_credits')).toBe(daily ? 1 : 0);
    } finally { ctx.db.$client.close(); }
  });
});

it.each(['shop', 'mythic'] as const)('never backdates a confirmed %s order after clock rollback', async kind => {
  const ctx = makeCtx({ nowMs });
  try {
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.config.modules.daily = true;
    ctx.db.update(schema.users).set({ ratingHighWater: MYTHIC_UNLOCK_RATING, cash: 5000, shards: 2000 }).run();
    const customId = await card(ctx, kind);
    dailyRouterHooks.preDispatch!(ctx, 'u1');
    ctx.setNow(nowMs - 1);
    const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = writes();
    const b = fakeButton({ customId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction(), dailyRouterHooks);
    expect(b.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('No charge') });
    expect(writes()).toBe(before);
    expect(ctx.db.select().from(schema.users).get()?.lastShopCreditDay).toBeNull();
  } finally { ctx.db.$client.close(); }
});

it('expires a keyed paid shop confirmation after reset even though its receipt survives', async () => {
  const ctx = makeCtx({ nowMs });
  try {
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.db.update(schema.users).set({ cash: 5000 }).run();
    const customId = await card(ctx, 'shop');
    const click = () => fakeButton({ customId, user: 'u1', messageId: 'paid-shop' });
    await routeInteraction(ctx, testRegistry, click().asInteraction());
    adminReset(ctx, 'u1');
    expect(ctx.db.select().from(schema.txLog).where(eq(schema.txLog.purchaseMessageId, 'paid-shop')).get()?.purchasedEggId)
      .toBeGreaterThan(0);
    const retry = click();
    const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = writes();
    await routeInteraction(ctx, testRegistry, retry.asInteraction(), dailyRouterHooks);
    expect(retry.replies[0]).toMatchObject({ content: expect.stringContaining('earlier park'), flags: MessageFlags.Ephemeral });
    expect(writes()).toBe(before);
  } finally { ctx.db.$client.close(); }
});

describe('private Mythic orders', () => {
  it('prepares and credits a purchase on its debit day across UTC midnight', async () => {
    const ctx = makeCtx({ nowMs: nowMs - 1 });
    try {
      getOrCreateUser(ctx, 'u1', 'Reg');
      ctx.config.modules.daily = true;
      ctx.db.update(schema.users).set({ ratingHighWater: MYTHIC_UNLOCK_RATING, shards: 500 }).run();
      const customId = await card(ctx, 'mythic');
      const debit = ctx.economy.apply.bind(ctx.economy);
      vi.spyOn(ctx.economy, 'apply').mockImplementationOnce((...args) => {
        const id = debit(...args);
        ctx.setNow(nowMs);
        return id;
      });
      const b = fakeButton({ customId, user: 'u1' });
      const post = vi.fn();
      await routeInteraction(ctx, testRegistry, b.asInteraction(), { preDispatch: dailyRouterHooks.preDispatch, postDispatch: post });
      expect(b.replyKinds).toEqual(['update']);
      expect(ctx.db.select().from(schema.users).get()?.lastShopCreditDay).toBe(16);
      const days = ctx.db.select().from(schema.dailyQuests).all().map(q => q.dayKey);
      expect(new Set(days)).toEqual(new Set(['1970-01-17']));
      expect(readStat(ctx, 'u1', 'shop_season_credits')).toBe(1);
      expect(post.mock.calls[0][0].now()).toBe(nowMs);
    } finally { ctx.db.$client.close(); }
  });

  it('binds daily progress to the park charged even when the receipt arrives after reset', async () => {
    const ctx = makeCtx({ nowMs });
    try {
      getOrCreateUser(ctx, 'u1', 'Reg');
      ctx.config.modules.daily = true;
      ctx.db.update(schema.users).set({ ratingHighWater: MYTHIC_UNLOCK_RATING, shards: 2000 }).run();
      const customId = await card(ctx, 'mythic');
      const hooks = { preDispatch: dailyRouterHooks.preDispatch, postDispatch: vi.fn() };
      const button = fakeButton({ customId, user: 'u1' });
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      vi.spyOn(button.asInteraction() as ButtonInteraction, 'update').mockImplementation(async () => {
        await pending;
        return {} as never;
      });
      const routed = routeInteraction(ctx, testRegistry, button.asInteraction(), hooks);
      expect(readStat(ctx, 'u1', 'shop_season_credits')).toBe(1);
      adminReset(ctx, 'u1');
      finish();
      await routed;
      expect(hooks.postDispatch).not.toHaveBeenCalled();
    } finally { ctx.db.$client.close(); }
  });

  it.each(['legacy', 'public', 'other player', 'shortfall', 'reset', 'paid reset', 'deleted', 'replacement'])('rejects %s before hooks or writes', async kind => {
    const ctx = makeCtx({ nowMs });
    try {
      const owner = 'u1';
      const open = () => {
        getOrCreateUser(ctx, owner, 'Reg');
        ctx.db.update(schema.users).set({ ratingHighWater: MYTHIC_UNLOCK_RATING, shards: 2000 }).run();
      };
      open();
      const quote = await card(ctx, 'mythic');
      const messageId = 'private-order';
      if (kind === 'shortfall') ctx.db.update(schema.users).set({ shards: 499 }).run();
      if (kind === 'paid reset') {
        const first = fakeButton({ customId: quote, user: owner, messageId });
        await routeInteraction(ctx, testRegistry, first.asInteraction());
        expect(first.replyKinds).toEqual(['update']);
      }
      if (kind === 'reset' || kind === 'paid reset') { adminReset(ctx, owner); open(); }
      if (kind === 'paid reset') {
        expect(ctx.db.select().from(schema.txLog).where(eq(schema.txLog.purchaseMessageId, messageId)).get()?.purchasedEggId)
          .toBeGreaterThan(0);
      }
      if (kind === 'deleted' || kind === 'replacement') {
        resolveDeletion(ctx, owner, beginDeletion(ctx, owner)!, true);
        if (kind === 'replacement') open();
      }
      const customId = kind === 'legacy' ? 'mythic:buy:u1:indominus:500' : quote;
      const click = fakeButton({ customId, messageId, user: kind === 'other player' ? 'u2' : owner, ephemeral: kind !== 'public' });
      const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
      const before = writes();
      const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
      await routeInteraction(ctx, testRegistry, click.asInteraction(), hooks);
      expect(click.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringMatching(/expired|earlier park|not your purchase|Not enough shards/) });
      expect(hooks.preDispatch).not.toHaveBeenCalled();
      expect(hooks.postDispatch).not.toHaveBeenCalled();
      expect(writes()).toBe(before);
    } finally { ctx.db.$client.close(); }
  });
});

describe.each(['shop', 'mythic'] as const)('%s durable egg purchase', kind => {
  it('records one confirmed sale across simultaneous clicks, a failed Discord update and a restart', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'dw-egg-receipt-'));
    const file = join(scratch, 'synthetic.db');
    let ctx = makeCtx({ nowMs, db: createDb(file) });
    try {
      getOrCreateUser(ctx, 'u1', 'Reg');
      ctx.db.update(schema.users).set({ ratingHighWater: MYTHIC_UNLOCK_RATING, cash: 5000, shards: 2000 }).run();
      const customId = await card(ctx, kind);
      const messageId = 'first-card';
      const clicks = [1, 2].map(() => fakeButton({ customId, messageId, user: 'u1' }));
      vi.spyOn(clicks[0].asInteraction() as ButtonInteraction, 'update').mockRejectedValueOnce(new Error('receipt unavailable'));
      await Promise.all(clicks.map(b => routeInteraction(ctx, testRegistry, b.asInteraction())));
      const eggs = ctx.db.select().from(schema.eggs).all();
      expect(eggs).toHaveLength(1);
      const eggId = eggs[0].id;
      expect(clicks[0].replies[0]).toMatchObject({ content: expect.stringContaining(`Purchase recorded for egg #${eggId}`), flags: MessageFlags.Ephemeral });
      const alreadyUsed = { content: expect.stringContaining(`already used for egg #${eggId}`), flags: MessageFlags.Ephemeral };
      expect(clicks[1].replies[0]).toMatchObject(alreadyUsed);
      const charge = kind === 'shop' ? { cashDelta: -eggPriceAt('common', nowMs), shardsDelta: 0 }
        : { cashDelta: 0, shardsDelta: -MYTHIC_SHARD_COST };
      const wallet = { cash: 5000 + charge.cashDelta, shards: 2000 + charge.shardsDelta };
      expect(ctx.db.select().from(schema.users).get()).toMatchObject(wallet);
      expect(ctx.db.select().from(schema.txLog).where(eq(schema.txLog.purchaseMessageId, messageId)).all())
        .toEqual([expect.objectContaining({ ...charge, userId: 'u1', purchasedEggId: eggId })]);
      expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(1);
      ctx.db.delete(schema.eggs).run(); // historical receipt outlives the purchased egg
      ctx.db.$client.close();
      ctx = makeCtx({ nowMs: nowMs + 86_400_000, db: createDb(file) });
      const retry = fakeButton({ customId, messageId, user: 'u1' });
      vi.spyOn(retry.asInteraction() as ButtonInteraction, 'reply').mockRejectedValueOnce(new Error('duplicate receipt unavailable'));
      await routeInteraction(ctx, testRegistry, retry.asInteraction());
      expect(retry.replies[0]).toMatchObject({ content: expect.stringContaining(`Purchase recorded for egg #${eggId}`), flags: MessageFlags.Ephemeral });
      expect(ctx.db.select().from(schema.users).get()).toMatchObject(wallet);
      expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(0);
      expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(1);
      ctx.setNow(nowMs);
      const fresh = fakeButton({ customId: await card(ctx, kind), messageId: 'second-card', user: 'u1' });
      await routeInteraction(ctx, testRegistry, fresh.asInteraction());
      expect(fresh.replyKinds).toEqual(['update']);
      expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(2);
      expect(ctx.db.select().from(schema.users).get()).toMatchObject({ cash: wallet.cash + charge.cashDelta, shards: wallet.shards + charge.shardsDelta });
    } finally {
      if (ctx.db.$client.open) ctx.db.$client.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

it('rolls back the wallet, inventory and receipt together when the purchase statistic fails', () => {
  const ctx = makeCtx({ nowMs });
  try {
    const original = getOrCreateUser(ctx, 'u1', 'Reg');
    const initialLedger = ctx.db.select().from(schema.txLog).all();
    const older = { messageId: 'retry-card', price: eggPriceAt('common', nowMs) };
    // @ts-expect-error Old JavaScript callers can still omit the now-required park key.
    expect(() => buyEgg(ctx, 'u1', 'common', older)).toThrow(/older quote has expired/);
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(original.cash);
    expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.txLog).all()).toEqual(initialLedger);
    const quote = { ...older, park: parkControlKey(ctx, 'u1')! };
    ctx.db.$client.exec("CREATE TRIGGER fail_stat BEFORE INSERT ON user_stats BEGIN SELECT RAISE(ABORT, 'synthetic stat failure'); END");
    let cause: unknown;
    try { buyEgg(ctx, 'u1', 'common', quote); }
    catch (err) { cause = (err as Error).cause ?? err; }
    expect(cause).toMatchObject({ message: expect.stringContaining('synthetic stat failure') });
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(original.cash);
    expect(ctx.db.select().from(schema.eggs).all()).toEqual([]);
    expect(ctx.db.select().from(schema.txLog).all()).toEqual(initialLedger);
    expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(0);
    ctx.db.$client.exec('DROP TRIGGER fail_stat');
    expect(buyEgg(ctx, 'u1', 'common', quote).rarity).toBe('common');
  } finally { ctx.db.$client.close(); }
});

it.each(['shop:againyes:u1:common:500', 'mythic:confirm:indominus'])('expires the old card %s before touching the wallet', async customId => {
  const ctx = makeCtx();
  try {
    getOrCreateUser(ctx, 'u1', 'Reg');
    const b = fakeButton({ customId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replies[0]).toMatchObject({ content: expect.stringContaining('expired'), flags: MessageFlags.Ephemeral });
    expect(ctx.db.select().from(schema.eggs).all()).toEqual([]);
    expect(readStat(ctx, 'u1', 'shop_purchases')).toBe(0);
  } finally { ctx.db.$client.close(); }
});
