import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { MessageFlags } from 'discord.js';
import { fakeButton, fakeCommand, fakeSelect, makeCtx, testRegistry, type FakeInteraction } from './harness.js';
import { routeInteraction } from '../src/core/router.js';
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
  const id = JSON.stringify(view).match(new RegExp('rescuelist:[a-z0-9-]+:[0-9]+:' + action + '"'))?.[0];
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

  it('keeps an unaffordable selection editable, supports deselection and cancel', async () => {
    const { ctx, open, pick, click, wallet } = setup(3);
    const three = await pick(await open(), ['1','2','3']);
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
