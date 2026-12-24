import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { MessageFlags } from 'discord.js';
import { fakeButton, fakeCommand, fakeSelect, makeCtx, testRegistry, type FakeInteraction } from './harness.js';
import { adminReset } from '../src/modules/admin/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { routeInteraction } from '../src/core/router.js';
import { logger } from '../src/core/logger.js';
import { schema } from '../src/core/db/index.js';
import { RARITY } from '../src/data/rarity.js';
import { readStat } from '../src/core/stats.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { escapedRoster, rescueSelected } from '../src/modules/care/service.js';

function setup(count: number) {
  const ctx = makeCtx();
  getOrCreateUser(ctx, 'u', 'Park');
  for (let i = 0; i < count; i++) ctx.db.insert(schema.dinos).values({
    userId: 'u', speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0, escapedAt: 12,
  }).run();
  const wallet = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u')).get()!.cash;
  const run = async (i: FakeInteraction) => {
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    return i.replies[0];
  };
  const open = () => run(fakeCommand({ user: 'u', name: 'rescue' }));
  const pick = (view: unknown, ids: string[]) => run(fakeSelect({ user: 'u', customId: control(view, 'pick'), values: ids }));
  const click = (view: unknown, action: string, user = 'u') => run(fakeButton({ user, ephemeral: true, customId: control(view, action) }));
  const single = (dino = 1) => run(fakeCommand({ user: 'u', guild: 'g', name: 'rescue', options: { dino } }));
  return { ctx, wallet, open, single, pick, click };
}
function control(view: unknown, action: string): string {
  const id = JSON.stringify(view).match(new RegExp('rescuelist:[a-z0-9-]+:[a-z0-9-]+:' + action + '"'))?.[0];
  if (!id) throw new Error('No ' + action + ' control: ' + JSON.stringify(view));
  return id.slice(0, -1);
}

describe('private individual rescue', () => {
  it('quotes only the selected animal and charges once when the owner confirms', async () => {
    const { ctx, single, wallet, click } = setup(2);
    ctx.db.update(schema.dinos).set({ nickname: 'Willow' }).where(eq(schema.dinos.id, 2)).run();
    const ledger = () => ctx.db.select().from(schema.txLog).all().length;
    const before = ledger();
    const preview = await single(2);
    expect(preview).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('#2 Willow (Triceratops)') });
    expect(JSON.stringify(preview)).toContain('$240');
    expect(JSON.stringify(preview)).not.toContain('care:feed');
    await click(preview, 'confirm', 'other');
    const publicClick = fakeButton({ user: 'u', customId: control(preview, 'confirm'), guild: 'g', ephemeral: false });
    await routeInteraction(ctx, testRegistry, publicClick.asInteraction());
    expect(publicClick.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(ledger()).toBe(before);
    expect(wallet()).toBe(500);
    expect(escapedRoster(ctx, 'u')).toHaveLength(2);
    const receipts = await Promise.all([click(preview, 'confirm'), click(preview, 'confirm')]);
    expect(receipts.filter(r => JSON.stringify(r).includes('care:feed:u:2'))).toHaveLength(1);
    expect(wallet()).toBe(260);
    expect(ledger()).toBe(before + 1);
    expect(escapedRoster(ctx, 'u').map(d => d.id)).toEqual([1]);
  });

  it.each(['cancel', 'replace', 'expire', 'reset', 'escape', 'rename', 'price', 'balance'])(
    'rejects a stale or unaffordable individual confirmation (%s)', async change => {
      const { ctx, single, click, open, wallet } = setup(1);
      const preview = await single();
      const original = RARITY.common.incomePerHr;
      try {
        if (change === 'cancel') await click(preview, 'cancel');
        if (change === 'replace') await open();
        if (change === 'expire') ctx.setNow(ctx.now() + 600_000);
        if (change === 'reset') adminReset(ctx, 'u');
        if (change === 'escape') ctx.db.update(schema.dinos).set({ escapedAt: 13 }).run();
        if (change === 'rename') ctx.db.update(schema.dinos).set({ nickname: 'Ivy' }).run();
        if (change === 'price') RARITY.common.incomePerHr++;
        if (change === 'balance') ctx.db.update(schema.users).set({ cash: 239 }).run();
        const before = wallet();
        const reply = await click(preview, 'confirm');
        expect(JSON.stringify(reply)).not.toContain('care:feed');
        expect(wallet()).toBe(before);
        expect(escapedRoster(ctx, 'u')).toHaveLength(change === 'reset' ? 0 : 1);
      } finally {
        RARITY.common.incomePerHr = original;
      }
    });

  it('retires a changed individual quote on cancellation without opening quests', async () => {
    const { ctx, single, click } = setup(1);
    const preview = await single();
    ctx.db.update(schema.dinos).set({ nickname: 'Ivy' }).run();
    const preDispatch = vi.fn(), postDispatch = vi.fn();
    const cancel = fakeButton({ customId: control(preview, 'cancel'), user: 'u', ephemeral: true });
    await routeInteraction(ctx, testRegistry, cancel.asInteraction(), { preDispatch, postDispatch });
    expect(preDispatch).not.toHaveBeenCalled();
    expect(postDispatch).not.toHaveBeenCalled();
    expect(await click(preview, 'confirm')).toMatchObject({ content: expect.stringContaining('expired') });
  });

  it('keeps the receipt and Feed it private after a failed edit and blocks a replay', async () => {
    const { ctx, single, click, wallet } = setup(1);
    const view = await single();
    const button = fakeButton({ user: 'u', customId: control(view, 'confirm'), ephemeral: true });
    const i = button.asInteraction();
    if (!i.isButton()) throw new Error('expected button');
    vi.spyOn(i, 'editReply').mockRejectedValue(new Error('lost edit'));
    await routeInteraction(ctx, testRegistry, i);
    expect(button.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(JSON.stringify(button.replies[0])).toContain('care:feed:u:1');
    expect(button.replies[0]).toMatchObject({ content: 'Recaptured your Triceratops for 240 cash.' });
    expect(button.replies[0]).not.toHaveProperty('files');
    expect(await click(view, 'confirm')).toMatchObject({ content: expect.stringContaining('expired') });
    expect(wallet()).toBe(260);
  });
});

describe('private rescue list', () => {
  it.each(['pick', 'all', 'confirm'])('ignores an expired %s before preparing the replacement park', async action => {
    const { ctx, open, pick, wallet } = setup(1);
    const view = await pick(await open(), ['1']);
    const customId = control(view, action);
    const i = action === 'pick' ? fakeSelect({ user: 'u', customId, values: ['1'], ephemeral: true })
      : fakeButton({ user: 'u', customId, ephemeral: true });
    adminReset(ctx, 'u');
    const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = writes();
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('expired') });
    expect(writes()).toBe(before);
    expect(wallet()).toBe(500);
  });

  it('skips progress on stale selections, invalid values, repeated confirms and a changed escape', async () => {
    const { ctx, open, pick, wallet } = setup(1);
    const first = await open();
    const selected = await pick(first, ['1']);
    const preDispatch = vi.fn();
    const postDispatch = vi.fn();
    const hooks = { preDispatch, postDispatch };
    const press = async (view: unknown, action: string) => {
      const i = fakeButton({ user: 'u', customId: control(view, action), ephemeral: true });
      await routeInteraction(ctx, testRegistry, i.asInteraction(), hooks);
    };
    await press(first, 'all');
    const bad = fakeSelect({ user: 'u', customId: control(selected, 'pick'), values: ['99'], options: ['1'] });
    await routeInteraction(ctx, testRegistry, bad.asInteraction(), hooks);
    ctx.db.update(schema.dinos).set({ escapedAt: 13 }).run();
    await press(selected, 'confirm');
    await press(selected, 'confirm');
    expect(preDispatch).not.toHaveBeenCalled();
    expect(postDispatch).not.toHaveBeenCalled();
    expect(wallet()).toBe(500);
  });

  it('binds selection and successful payment to the original park, even across a delayed receipt', async () => {
    const { ctx, open } = setup(1);
    const preDispatch = vi.fn(dailyRouterHooks.preDispatch!);
    const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
    const hooks = { preDispatch, postDispatch };
    const pick = fakeSelect({ user: 'u', customId: control(await open(), 'pick'), values: ['1'], ephemeral: true });
    await routeInteraction(ctx, testRegistry, pick.asInteraction(), hooks);
    expect(postDispatch).toHaveBeenCalledTimes(1);
    expect(postDispatch.mock.calls[0][2].park).toBe(parkControlKey(ctx, 'u'));
    const i = fakeButton({ user: 'u', customId: control(pick.replies[0], 'confirm'), ephemeral: true }).asInteraction();
    if (!i.isButton()) throw new Error('expected button');
    let charged = false;
    vi.spyOn(i, 'editReply').mockImplementationOnce(async () => {
      charged = readStat(ctx, 'u', 'dinos_rescued') === 1;
      adminReset(ctx, 'u');
      return {} as never;
    });
    await routeInteraction(ctx, testRegistry, i, hooks);
    expect(charged).toBe(true);
    expect(preDispatch).toHaveBeenCalledTimes(2);
    expect(postDispatch).toHaveBeenCalledTimes(1);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  });

  it('uses the payment time for every rescue when the daily hook crosses midnight', () => {
    const { ctx, wallet } = setup(2);
    const at = 86_400_000 - 1;
    ctx.setNow(at);
    const observed: number[] = [];
    const park = parkControlKey(ctx, 'u')!;
    rescueSelected(ctx, 'u', park, escapedRoster(ctx, 'u'), at + 60_000, () => {
      ctx.setNow(at + 1);
      return { ...ctx, preparePlayerProgress: op => { observed.push(op.now()); } };
    });
    expect(observed).toEqual([at, at]);
    expect(wallet()).toBe(20);
  });

  it('rolls back daily preparation and both fees after a second rescue fails, then permits one retry', async () => {
    const { ctx, wallet, open, click } = setup(2);
    const chosen = await click(await open(), 'all');
    const id = control(chosen, 'confirm');
    const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
    const press = () => routeInteraction(ctx, testRegistry,
      fakeButton({ user: 'u', customId: id, ephemeral: true }).asInteraction(), { ...dailyRouterHooks, postDispatch });
    ctx.db.$client.exec(`CREATE TEMP TRIGGER fail_later_rescue BEFORE UPDATE OF escaped_at_ms ON dinos
      WHEN OLD.id = 2 BEGIN SELECT RAISE(ABORT, 'synthetic second rescue failure'); END;`);
    await press();
    expect(postDispatch).not.toHaveBeenCalled();
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
    expect(escapedRoster(ctx, 'u')).toHaveLength(2);
    expect(wallet()).toBe(500);
    ctx.db.$client.exec('DROP TRIGGER fail_later_rescue');
    await press();
    await press();
    expect(postDispatch).toHaveBeenCalledTimes(1);
    expect(readStat(ctx, 'u', 'dinos_rescued')).toBe(2);
    expect(wallet()).toBe(20);
  });

  it('selects across pages, quotes the exact total and commits just once', async () => {
    const { ctx, open, pick, click, wallet } = setup(21);
    const first = await open();
    expect(first).toMatchObject({ flags: MessageFlags.Ephemeral });
    const chosen = await pick(first, ['1']);
    const secondPage = await click(chosen, 'next');
    const both = await pick(secondPage, ['21']);
    expect(both).toMatchObject({ content: expect.stringContaining('$480') });
    expect(await click(both, 'confirm', 'other')).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(await click(chosen, 'confirm')).toMatchObject({ content: expect.stringContaining('latest') });
    expect(wallet()).toBe(500);
    expect(await click(both, 'confirm')).toMatchObject({ content: expect.stringContaining('Rescued **2**'), components: [] });
    expect(await click(both, 'confirm')).toMatchObject({ content: expect.stringContaining('expired') });
    expect(wallet()).toBe(20);
    expect(readStat(ctx, 'u', 'dinos_rescued')).toBe(2);
    expect(escapedRoster(ctx, 'u')).toHaveLength(19);
  });

  it('selects the quoted roster across three pages and keeps the bill editable until confirmation', async () => {
    const { ctx, open, pick, click, wallet } = setup(48);
    ctx.db.update(schema.users).set({ cash: 12_000 }).where(eq(schema.users.discordId, 'u')).run();
    const first = await open();
    // This later escape was never part of the quoted roster.
    ctx.db.insert(schema.dinos).values({
      userId: 'u', speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0, escapedAt: 13,
    }).run();
    expect(JSON.stringify(first)).toContain('Select all 48');
    const last = await click(await click(first, 'next'), 'next');
    const all = await click(last, 'all');
    expect(all).toMatchObject({ content: expect.stringContaining('**48** · Total: **$11,520**') });
    expect(wallet()).toBe(12_000);
    expect(escapedRoster(ctx, 'u')).toHaveLength(49);
    const edited = await pick(all, ['41', '42', '43', '44', '45', '46', '47']);
    expect(edited).toMatchObject({ content: expect.stringContaining('**47** · Total: **$11,280**') });
    expect(await click(all, 'confirm')).toMatchObject({ content: expect.stringContaining('latest') });
    expect(wallet()).toBe(12_000);
    expect(await click(edited, 'confirm')).toMatchObject({ content: expect.stringContaining('Rescued **47** for **$11,280**') });
    expect(await click(edited, 'confirm')).toMatchObject({ content: expect.stringContaining('expired') });
    expect(wallet()).toBe(720);
    expect(escapedRoster(ctx, 'u').map(d => d.id)).toEqual([48, 49]);
  });

  it('clears all choices on one page while retaining choices on another', async () => {
    const { open, pick, click, wallet } = setup(21);
    const first = await pick(await open(), ['1']);
    const second = await pick(await click(first, 'next'), ['21']);
    const cleared = await click(second, 'clear');
    expect(cleared).toMatchObject({ content: expect.stringContaining('$240') });
    await click(cleared, 'confirm');
    expect(wallet()).toBe(260);
  });

  it('delivers a private receipt after a failed update without charging again', async () => {
    const { ctx, open, pick, click, wallet } = setup(1);
    const view = await pick(await open(), ['1']);
    const press = fakeButton({ user: 'u', customId: control(view, 'confirm') });
    const i = press.asInteraction();
    if (!i.isButton()) throw new Error('expected button');
    vi.spyOn(i, 'editReply').mockRejectedValue(new Error('synthetic delivery failure'));
    await routeInteraction(ctx, testRegistry, i);
    expect(press.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('Rescued **1**') });
    expect(await click(view, 'confirm')).toMatchObject({ content: expect.stringContaining('expired') });
    expect(wallet()).toBe(260);
  });

  it('leaves the wallet and escape state alone if Discord cannot acknowledge confirmation', async () => {
    const { ctx, open, pick, wallet } = setup(1);
    const view = await pick(await open(), ['1']);
    const i = fakeButton({ user: 'u', customId: control(view, 'confirm') }).asInteraction();
    if (!i.isButton()) throw new Error('expected button');
    vi.spyOn(i, 'deferUpdate').mockRejectedValue(new Error('expired click'));
    await routeInteraction(ctx, testRegistry, i);
    expect(wallet()).toBe(500);
    expect(escapedRoster(ctx, 'u')).toHaveLength(1);
    expect(readStat(ctx, 'u', 'dinos_rescued')).toBe(0);
  });

  it.each([-1, 0])('checks the deadline after acquiring the writer at expiry offset %i ms', async offset => {
    const { ctx, open, click, wallet } = setup(1);
    const expiresAt = ctx.now() + 10 * 60_000;
    const chosen = await click(await open(), 'all');
    const press = fakeButton({ user: 'u', customId: control(chosen, 'confirm'), ephemeral: true });
    // Discord has answered in time. Simulate the wait for the immediate transaction.
    const atPayment = { ...ctx, now: () => expiresAt + (ctx.db.$client.inTransaction ? offset : -1) };
    const preDispatch = vi.fn(dailyRouterHooks.preDispatch!);
    await routeInteraction(atPayment, testRegistry, press.asInteraction(), { preDispatch });
    expect(wallet()).toBe(offset < 0 ? 260 : 500);
    expect(preDispatch).toHaveBeenCalledTimes(offset < 0 ? 1 : 0);
    expect(escapedRoster(ctx, 'u')).toHaveLength(offset < 0 ? 0 : 1);
    if (offset === 0) {
      expect(press.replies[0]).toMatchObject({ content: expect.stringContaining('expired') });
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
    }
  });

  it('expires a quote at ten minutes even if Discord is still acknowledging Confirm', async () => {
    const { ctx, wallet, open, click } = setup(1);
    const chosen = await click(await open(), 'all');
    const i = fakeButton({ user: 'u', customId: control(chosen, 'confirm'), ephemeral: true }).asInteraction();
    if (!i.isButton()) throw new Error('expected button');
    const defer = i.deferUpdate.bind(i);
    vi.spyOn(i, 'deferUpdate').mockImplementationOnce(async () => {
      const result = await defer();
      ctx.setNow(ctx.now() + 10 * 60_000);
      return result;
    });
    const preDispatch = vi.fn(dailyRouterHooks.preDispatch!);
    await routeInteraction(ctx, testRegistry, i, { preDispatch });
    expect(preDispatch).not.toHaveBeenCalled();
    expect(wallet()).toBe(500);
    expect(escapedRoster(ctx, 'u')).toHaveLength(1);
  });

  it.each(['all', 'clear'])('ignores a disabled %s button before preparing player state', async action => {
    const { ctx, open, click } = setup(1);
    const first = await open();
    const view = action === 'all' ? await click(first, 'all') : first;
    const button = fakeButton({ user: 'u', customId: control(view, action), ephemeral: true });
    const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = writes();
    await routeInteraction(ctx, testRegistry, button.asInteraction(), dailyRouterHooks);
    expect(writes()).toBe(before);
    expect(button.deferOpts).toHaveLength(1);
  });

  it.each(['next', 'cancel'])('skips preparation when the park is reset during %s delivery', async action => {
    const { ctx, open } = setup(21);
    const i = fakeButton({ user: 'u', customId: control(await open(), action), ephemeral: true }).asInteraction();
    if (!i.isButton()) throw new Error('expected button');
    const update = i.update.bind(i);
    vi.spyOn(i, 'update').mockImplementationOnce(async payload => {
      const result = await update(payload);
      adminReset(ctx, 'u');
      return result;
    });
    const preDispatch = vi.fn(dailyRouterHooks.preDispatch!);
    const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
    await routeInteraction(ctx, testRegistry, i, { preDispatch, postDispatch });
    expect(i.update).toHaveBeenCalledTimes(1);
    expect(preDispatch).not.toHaveBeenCalled();
    expect(postDispatch).not.toHaveBeenCalled();
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  });

  it('retains the previous selection when Discord rejects a page edit', async () => {
    const { ctx, open, pick, click, wallet } = setup(21);
    const chosen = await pick(await open(), ['1']);
    const i = fakeButton({ user: 'u', customId: control(chosen, 'next') }).asInteraction();
    if (!i.isButton()) throw new Error('expected button');
    vi.spyOn(i, 'update').mockRejectedValue(new Error('edit rejected'));
    const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = writes();
    await routeInteraction(ctx, testRegistry, i, dailyRouterHooks);
    expect(writes()).toBe(before);
    await click(chosen, 'confirm');
    expect(wallet()).toBe(260);
  });

  it('gives a reopen route when Discord displayed a page but lost the acknowledgement', async () => {
    const { ctx, open, pick, click, wallet } = setup(21);
    const chosen = await pick(await open(), ['1']);
    const press = fakeButton({ user: 'u', customId: control(chosen, 'next') });
    const i = press.asInteraction();
    if (!i.isButton()) throw new Error('expected button');
    const update = i.update.bind(i);
    vi.spyOn(i, 'update').mockImplementation(async (payload) => {
      await update(payload);
      throw new Error('lost acknowledgement');
    });
    await routeInteraction(ctx, testRegistry, i);
    // A second edit from the still-valid previous page publishes a different selection.
    const newer = await pick(chosen, ['2', '3']);
    expect(await click(press.replies[0], 'confirm')).toMatchObject({ content: expect.stringContaining('reopen /rescue') });
    expect(wallet()).toBe(500);
    expect(escapedRoster(ctx, 'u')).toHaveLength(21);
    await click(newer, 'confirm');
    expect(wallet()).toBe(20);
    expect(escapedRoster(ctx, 'u').map(d => d.id)).toEqual([1, ...Array.from({ length: 18 }, (_, i) => i + 4)]);
  });

  it('reports cancellation privately if the original message cannot be updated', async () => {
    const { ctx, open, pick, click, wallet } = setup(1);
    const chosen = await pick(await open(), ['1']);
    const press = fakeButton({ user: 'u', customId: control(chosen, 'cancel') });
    const i = press.asInteraction();
    if (!i.isButton()) throw new Error('expected button');
    vi.spyOn(i, 'update').mockRejectedValue(new Error('failed edit'));
    await routeInteraction(ctx, testRegistry, i);
    expect(press.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('Rescue cancelled') });
    expect(await click(chosen, 'confirm')).toMatchObject({ content: expect.stringContaining('expired') });
    expect(wallet()).toBe(500);
  });

  it('only charges once for two confirmations awaiting acknowledgement', async () => {
    const { open, pick, click, wallet } = setup(1);
    const chosen = await pick(await open(), ['1']);
    const results = await Promise.all([click(chosen, 'confirm'), click(chosen, 'confirm')]);
    expect(results.filter(r => JSON.stringify(r).includes('Rescued **1**'))).toHaveLength(1);
    expect(wallet()).toBe(260);
  });

  it('omits private Discord request details from delivery-error logging', async () => {
    const { ctx } = setup(1);
    const i = fakeCommand({ user: 'u', name: 'rescue' }).asChatInput();
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      vi.spyOn(i, 'reply').mockRejectedValueOnce(Object.assign(new Error('fixture'), { requestBody: { json: 'private-roster-fixture' } }));
      await routeInteraction(ctx, testRegistry, i);
      expect(log).toHaveBeenCalledWith({ operation: 'care.rescue', stage: 'dispatch' }, expect.any(String));
    } finally { log.mockRestore(); }
  });

  it('keeps an unaffordable selection editable, supports deselection and cancel', async () => {
    const { ctx, open, pick, click, wallet } = setup(3);
    const three = await click(await open(), 'all');
    expect(await click(three, 'confirm')).toMatchObject({ content: expect.stringContaining('720') });
    expect(wallet()).toBe(500);
    const one = await pick(three, ['2']);
    expect(one).toMatchObject({ content: expect.stringContaining('$240') });
    expect(await click(one, 'cancel')).toMatchObject({ components: [] });
    expect(escapedRoster(ctx, 'u')).toHaveLength(3);
  });

  it('rolls back all fees, ledger entries, progress and rescues if a later selection changed', () => {
    const { ctx, wallet } = setup(2);
    const items = escapedRoster(ctx, 'u');
    const key = parkControlKey(ctx, 'u')!;
    const ledger = () => ctx.db.select().from(schema.txLog).all().length;
    const before = ledger();
    ctx.db.update(schema.dinos).set({ escapedAt: 13 }).where(eq(schema.dinos.id, items[1].id)).run();
    expect(() => rescueSelected(ctx, 'u', key, items, ctx.now() + 60_000)).toThrow('changed');
    expect(wallet()).toBe(500);
    expect(ledger()).toBe(before);
    expect(readStat(ctx, 'u', 'dinos_rescued')).toBe(0);
    expect(escapedRoster(ctx, 'u')).toHaveLength(2);
    expect(() => rescueSelected(ctx, 'u', key, [{ ...items[0], fee: 1 }], ctx.now() + 60_000)).toThrow('changed');
  });

  it('rejects a replaced list and controls issued to an earlier park', async () => {
    const { ctx, open, pick, click, wallet } = setup(1);
    const first = await pick(await open(), ['1']);
    const second = await pick(await open(), ['1']);
    expect(await click(first, 'confirm')).toMatchObject({ content: expect.stringContaining('expired') });
    ctx.db.update(schema.users).set({ parkInstance: 'replacement' }).run();
    expect(await click(second, 'confirm')).toMatchObject({ content: expect.stringContaining('expired') });
    expect(wallet()).toBe(500);
  });

  it('opens privately when no dinosaur needs rescue', async () => {
    expect(await setup(0).open()).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('accounted for') });
  });
});
