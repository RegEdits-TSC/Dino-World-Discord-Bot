import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { MessageFlags } from 'discord.js';
import { fakeButton, fakeCommand, fakeSelect, makeCtx, testRegistry, type FakeInteraction } from './harness.js';
import { routeInteraction } from '../src/core/router.js';
import { logger } from '../src/core/logger.js';
import { schema } from '../src/core/db/index.js';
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
  const click = (view: unknown, action: string, user = 'u') => run(fakeButton({ user, customId: control(view, action) }));
  return { ctx, wallet, open, pick, click };
}
function control(view: unknown, action: string): string {
  const id = JSON.stringify(view).match(new RegExp('rescuelist:[a-z0-9-]+:[a-z0-9-]+:' + action + '"'))?.[0];
  if (!id) throw new Error('No ' + action + ' control: ' + JSON.stringify(view));
  return id.slice(0, -1);
}

describe('private rescue list', () => {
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
    expect(JSON.stringify(first)).toContain('Select all 48');
    const last = await click(await click(first, 'next'), 'next');
    const all = await click(last, 'all');
    expect(all).toMatchObject({ content: expect.stringContaining('**48** · Total: **$11,520**') });
    expect(wallet()).toBe(12_000);
    expect(escapedRoster(ctx, 'u')).toHaveLength(48);
    // This later escape was never part of the quoted roster.
    ctx.db.insert(schema.dinos).values({
      userId: 'u', speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0, escapedAt: 13,
    }).run();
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

  it('retains the previous selection when Discord rejects a page edit', async () => {
    const { ctx, open, pick, click, wallet } = setup(21);
    const chosen = await pick(await open(), ['1']);
    const i = fakeButton({ user: 'u', customId: control(chosen, 'next') }).asInteraction();
    if (!i.isButton()) throw new Error('expected button');
    vi.spyOn(i, 'update').mockRejectedValue(new Error('edit rejected'));
    await routeInteraction(ctx, testRegistry, i);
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
    expect(() => rescueSelected(ctx, 'u', key, items)).toThrow('changed');
    expect(wallet()).toBe(500);
    expect(ledger()).toBe(before);
    expect(readStat(ctx, 'u', 'dinos_rescued')).toBe(0);
    expect(escapedRoster(ctx, 'u')).toHaveLength(2);
    expect(() => rescueSelected(ctx, 'u', key, [{ ...items[0], fee: 1 }])).toThrow('changed');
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
