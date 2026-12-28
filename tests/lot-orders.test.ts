import { replacementQuote } from '../src/modules/park/replacement.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { hubView } from '../src/modules/hub/service.js';
import { buildLot, getOrCreateUser } from '../src/modules/park/service.js';
import { fakeButton, fakeCommand, fakeSelect, makeCtx, replyText, testRegistry } from './harness.js';
import { confirmLot } from './lot-confirm.js';

const owner = '12345678901234567890';
let ctx: ReturnType<typeof makeCtx>;
const park = () => ctx.db.select().from(schema.users).get()!;
const lots = () => ctx.db.select().from(schema.lots).all();
const herb = 'herbivore_paddock';
const carn = 'carnivore_paddock';

beforeEach(() => {
  ctx = makeCtx({ nowMs: 1_000_000 });
  ctx.config.modules.park = true;
  getOrCreateUser(ctx, owner, 'Player');
  ctx.economy.apply(owner, { cash: 50_000 }, 'fixture', 0);
});
afterEach(() => ctx.db.$client.close());

async function preview(kind: string, lot?: number, interactionId = '1454121380465541121') {
  const i = fakeCommand({ user: owner, name: lot ? 'upgrade' : 'build', interactionId,
    options: lot ? { lot } : { kind } });
  await routeInteraction(ctx, testRegistry, i.asInteraction());
  expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
  return i.replies[0];
}

describe('private construction orders', () => {
  it('quotes repeated slash requests without spending and charges one confirmed build', async () => {
    const first = await preview(herb);
    const second = await preview(herb);
    expect(JSON.stringify(first)).toContain('2,000');
    expect(lots()).toHaveLength(0);
    expect(park().cash).toBe(50_500);
    const ok = await confirmLot(ctx, owner, first);
    expect(ok.replyKinds).toEqual(['update', 'followUp']);
    expect(ok.replies[1]).toMatchObject({ flags: MessageFlags.Ephemeral });
    await confirmLot(ctx, owner, second);
    expect(lots()).toHaveLength(1);
    expect(park().cash).toBe(48_500);
    await confirmLot(ctx, owner, await preview(herb, undefined, '1454121380465541122'));
    expect(lots()).toHaveLength(2);
    expect(park().cash).toBe(46_500);
  });

  it('does not turn a repeated free build into a paid one', async () => {
    ctx.db.update(schema.users).set({ starterPaddock: carn }).run();
    const first = await preview(carn);
    const second = await preview(carn);
    expect(JSON.stringify(first)).toContain('**0** cash');
    await confirmLot(ctx, owner, first);
    await confirmLot(ctx, owner, second);
    expect(lots()).toHaveLength(1);
    expect(park()).toMatchObject({ cash: 50_500, starterPaddock: null });
  });

  it('requires the actual owner, fresh terms and one confirmation per upgrade', async () => {
    const lot = buildLot(ctx, owner, herb);
    const card = await preview(herb, lot.id);
    const duplicate = await preview(herb, lot.id);
    expect(JSON.stringify(card)).toContain('5,000');
    await confirmLot(ctx, 'outsider', card);
    await confirmLot(ctx, owner, card, 1);
    expect(lots()[0].level).toBe(1);
    expect(park().cash).toBe(48_500);
    await confirmLot(ctx, owner, duplicate);
    expect(lots()[0].level).toBe(2);
    expect(park().cash).toBe(43_500);
    await confirmLot(ctx, owner, card);
    expect(lots()[0].level).toBe(2);
    expect(park().cash).toBe(43_500);
  });

  it.each(['build', 'upgrade'])('reports a committed %s privately when the message update fails', async action => {
    const lot = action === 'upgrade' ? buildLot(ctx, owner, herb) : undefined;
    const card = await preview(herb, lot?.id);
    const id = JSON.parse(JSON.stringify(card)).components[0].components[0].custom_id;
    const click = fakeButton({ user: owner, customId: id });
    const button = click.asInteraction();
    if (!button.isButton()) throw new Error('Expected a button');
    vi.spyOn(button, 'update').mockRejectedValueOnce(new Error('synthetic lost edit'));
    await routeInteraction(ctx, testRegistry, button);
    expect(click.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(replyText(click.replies[0])).toContain(lot ? 'level 2' : 'Built');
    if (!lot) expect(JSON.stringify(click.replies[0])).toContain(`park:builddino:${owner}:1:${parkControlKey(ctx, owner)}`);
    await confirmLot(ctx, owner, card);
    expect(park().cash).toBe(lot ? 43_500 : 48_500);
    expect(lots()).toHaveLength(1);
    expect(lots()[0].level).toBe(lot ? 2 : 1);
  });

  it.each(['build', 'upgrade'])('never recreates a deleted account on delayed %s delivery', async name => {
    const send = async (createdTimestamp: number) => {
      const cmd = fakeCommand({ name, user: owner, interactionId: String(createdTimestamp), createdTimestamp,
        options: name === 'build' ? { kind: herb } : { lot: 1 } });
      await routeInteraction(ctx, testRegistry, cmd.asInteraction());
      expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    };
    await send(ctx.now());
    const before = ctx.now();
    ctx.setNow(before + 10);
    // A deletion can wait for the writer while Discord issues another command.
    const issued = before + 1;
    expect(resolveDeletion(ctx, owner, beginDeletion(ctx, owner)!, true, issued)).toBe('deleted');
    await send(before);
    await send(issued + 1);
    await send(ctx.now());
    expect(ctx.db.select().from(schema.users).get()).toBeUndefined();
    expect(ctx.db.select().from(schema.foodInventory).all()).toHaveLength(0);
    await send(before + 20);
    expect(park().cash).toBe(500);
    expect(lots()).toHaveLength(0);
  });

  it('omits Assign when the tenth paddock becomes a facility during the edit', async () => {
    ctx.db.update(schema.users).set({ ratingHighWater: 950, cash: 10_000_000 }).run();
    for (let n = 0; n < 9; n++) buildLot(ctx, owner, herb);
    const id = JSON.parse(JSON.stringify(await preview(herb))).components[0].components[0].custom_id;
    const click = fakeButton({ user: owner, customId: id });
    const button = click.asInteraction();
    if (!button.isButton()) throw new Error('Expected a button');
    const update = button.update.bind(button);
    Object.assign(button, { update: async (payload: Parameters<typeof update>[0]) => {
      const result = await update(payload);
      const { key } = replacementQuote(ctx, owner, 'gene_lab', 10);
      buildLot(ctx, owner, 'gene_lab', { replacement: { lotId: 10, key } });
      return result;
    } });
    await routeInteraction(ctx, testRegistry, button);
    expect(lots().some(lot => lot.kind === 'gene_lab')).toBe(true);
    expect(click.replyKinds).toEqual(['update']);
    expect(replyText(click.replies[0])).toContain('Built');
  });

  it('rechecks Assign if the initial fallback was already acknowledged during a reset', async () => {
    const id = JSON.parse(JSON.stringify(await preview(herb))).components[0].components[0].custom_id;
    const click = fakeButton({ user: owner, customId: id });
    const button = click.asInteraction();
    if (!button.isButton()) throw new Error('Expected a button');
    vi.spyOn(button, 'update').mockRejectedValueOnce(new Error('synthetic lost edit'));
    vi.spyOn(button, 'reply').mockImplementationOnce(async () => {
      adminReset(ctx, owner);
      throw Object.assign(new Error('acknowledged'), { code: 40060 });
    });
    const send = vi.fn();
    Object.assign(button, { webhook: { send } });
    await routeInteraction(ctx, testRegistry, button);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('Built') });
    expect(send.mock.calls[0][0]).not.toHaveProperty('components');
  });

  it.each([0, 2])('skips progress when a paddock with %i residents cannot offer a picker', async count => {
    const purchase = await confirmLot(ctx, owner, await preview(herb));
    const id = JSON.parse(JSON.stringify(purchase.replies[1])).components[0].components[0].custom_id;
    if (count) {
      for (const lotId of [1, 1, null]) {
        ctx.db.insert(schema.dinos).values({ userId: owner, lotId, speciesId: 'triceratops', lastFedAt: ctx.now(), hatchedAt: ctx.now() }).run();
      }
    }
    const total = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = total();
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    const click = fakeButton({ user: owner, customId: id, ephemeral: true });
    await routeInteraction(ctx, testRegistry, click.asInteraction(), hooks);
    expect(click.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining(count ? 'full' : 'no herbivore') });
    expect(total()).toBe(before);
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
  });

  it('preserves a private purchase receipt without a stale assignment when the edit fails during reset', async () => {
    const id = JSON.parse(JSON.stringify(await preview(herb))).components[0].components[0].custom_id;
    const click = fakeButton({ user: owner, customId: id });
    const button = click.asInteraction();
    if (!button.isButton()) throw new Error('Expected a button');
    vi.spyOn(button, 'update').mockImplementationOnce(async () => {
      adminReset(ctx, owner);
      throw new Error('synthetic lost edit');
    });
    await routeInteraction(ctx, testRegistry, button);
    expect(click.replies).toHaveLength(1);
    expect(click.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('Built') });
    expect(click.replies[0]).not.toHaveProperty('components');
  });

  it('does not send an Assign follow-up after a reset during the Lots update', async () => {
    const card = await preview(herb);
    const id = JSON.parse(JSON.stringify(card)).components[0].components[0].custom_id;
    const click = fakeButton({ user: owner, customId: id });
    const button = click.asInteraction();
    if (!button.isButton()) throw new Error('Expected a button');
    const update = button.update.bind(button);
    Object.assign(button, { update: async (payload: Parameters<typeof update>[0]) => {
      const result = await update(payload);
      adminReset(ctx, owner);
      return result;
    } });
    await routeInteraction(ctx, testRegistry, button);
    expect(click.replyKinds).toEqual(['update']);
    expect(JSON.stringify(click.replies[0])).toContain('Built');
    expect(lots()).toHaveLength(0);
  });

  it('expires both steps of the private assignment after a reset without touching progress', async () => {
    ctx.db.insert(schema.dinos).values({ userId: owner, speciesId: 'triceratops', lastFedAt: ctx.now(), hatchedAt: ctx.now() }).run();
    const purchase = await confirmLot(ctx, owner, await preview(herb));
    const id = JSON.parse(JSON.stringify(purchase.replies[1])).components[0].components[0].custom_id;
    const assign = () => fakeButton({ user: owner, customId: id, ephemeral: true });
    const open = assign();
    await routeInteraction(ctx, testRegistry, open.asInteraction());
    const menu = JSON.parse(JSON.stringify(open.replies[0])).components[0].components[0];
    const pick = fakeSelect({ user: owner, customId: menu.custom_id, values: [menu.options[0].value], ephemeral: true });
    adminReset(ctx, owner);
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    const total = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = total();
    for (const i of [assign(), pick]) {
      await routeInteraction(ctx, testRegistry, i.asInteraction(), hooks);
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') });
      expect(i.replies[0]).not.toHaveProperty('components');
      expect(total()).toBe(before);
    }
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
  });

  it('keeps Assign in a private receipt if the follow-up fails after updating Lots', async () => {
    const card = await preview(herb);
    const id = JSON.parse(JSON.stringify(card)).components[0].components[0].custom_id;
    const click = fakeButton({ user: owner, customId: id });
    const button = click.asInteraction();
    if (!button.isButton()) throw new Error('Expected a button');
    vi.spyOn(button, 'followUp').mockRejectedValueOnce(new Error('synthetic lost follow-up'));
    await routeInteraction(ctx, testRegistry, button);
    expect(click.replyKinds).toEqual(['update', 'followUp']);
    expect(click.replies[1]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(JSON.stringify(click.replies[1])).toContain(`park:builddino:${owner}:1:${parkControlKey(ctx, owner)}`);
    expect(park().cash).toBe(48_500);
  });

  it('checks the original lot before settlement when submitting a picker after replacement', async () => {
    ctx.db.update(schema.users).set({ ratingHighWater: 950, cash: 10_000_000 }).run();
    for (let n = 0; n < 9; n++) buildLot(ctx, owner, herb);
    for (const lotId of [1, null]) {
      ctx.db.insert(schema.dinos).values({ userId: owner, lotId, speciesId: 'triceratops', lastFedAt: ctx.now(), hatchedAt: ctx.now() }).run();
    }
    const purchase = await confirmLot(ctx, owner, await preview(herb));
    const id = JSON.parse(JSON.stringify(purchase.replies[1])).components[0].components[0].custom_id;
    const open = fakeButton({ user: owner, customId: id, ephemeral: true });
    await routeInteraction(ctx, testRegistry, open.asInteraction());
    const menu = JSON.parse(JSON.stringify(open.replies[0])).components[0].components[0];
    const { key } = replacementQuote(ctx, owner, 'gene_lab', 10);
    buildLot(ctx, owner, 'gene_lab', { replacement: { lotId: 10, key } });
    ctx.setNow(ctx.now() + 72 * 3_600_000);
    const pick = fakeSelect({ user: owner, customId: menu.custom_id, values: [menu.options[0].value], ephemeral: true });
    const total = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = total();
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    await routeInteraction(ctx, testRegistry, pick.asInteraction(), hooks);
    expect(pick.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: 'This dashboard expired. Open /park view again.' });
    expect(total()).toBe(before);
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
  });

  it('expires a legacy unkeyed Upgrade confirmation even when its lot is gone', async () => {
    const lot = buildLot(ctx, owner, herb);
    const button = fakeButton({ user: owner, customId: `park:upgyes:${owner}:${lot.id}:1`, ephemeral: true });
    adminReset(ctx, owner);
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    await routeInteraction(ctx, testRegistry, button.asInteraction(), hooks);
    expect(button.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') });
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
  });

  it('prioritizes an expired Build quote over the replacement park’s duplicate facility', async () => {
    const old = await preview('gene_lab');
    adminReset(ctx, owner);
    ctx.economy.apply(owner, { cash: 100_000 }, 'fixture', 0);
    buildLot(ctx, owner, 'gene_lab');
    const click = await confirmLot(ctx, owner, old);
    expect(click.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') });
    expect(lots()).toHaveLength(1);
  });

  it('routes an old Upgrade confirmation to a fresh dashboard after reset', async () => {
    const old = await preview(herb, buildLot(ctx, owner, herb).id);
    adminReset(ctx, owner);
    const click = await confirmLot(ctx, owner, old);
    expect(click.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') });
  });

  it('rejects a card from before reset even at the same price and lot count', async () => {
    const old = await preview(herb);
    adminReset(ctx, owner);
    ctx.economy.apply(owner, { cash: 50_000 }, 'fixture', 0);
    const before = park().cash;
    const total = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const changes = total();
    const click = await confirmLot(ctx, owner, old);
    expect(click.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') });
    expect(total()).toBe(changes);
    expect(lots()).toHaveLength(0);
    expect(park().cash).toBe(before);
  });
});

describe('last slot with an unclaimed first-hatch paddock', () => {
  function almostFull() {
    ctx.db.update(schema.users).set({ ratingHighWater: 950, starterPaddock: carn }).run();
    for (let i = 0; i < 9; i++) buildLot(ctx, owner, herb);
  }

  it('offers the free alternative and cannot spend a second time', async () => {
    almostFull();
    const card = await preview('visitor_center');
    const before = park().cash;
    expect(JSON.stringify(card)).toContain('final slot');
    expect(JSON.stringify(card)).toContain('Carnivore Paddock');
    await confirmLot(ctx, owner, card, 2);
    await confirmLot(ctx, owner, card);
    expect(lots()).toHaveLength(10);
    expect(lots().at(-1)?.kind).toBe(carn);
    expect(park()).toMatchObject({ starterPaddock: null, cash: before });
  });

  it('leaves the free choice available when cash is short and the other grant is owed', async () => {
    almostFull();
    ctx.db.update(schema.users).set({ starterPaddock: herb, cash: 0 }).run();
    const card = await preview(carn);
    const failed = await confirmLot(ctx, owner, card);
    expect(replyText(failed.replies[0])).toContain('Not enough cash');
    expect(lots()).toHaveLength(9);
    await confirmLot(ctx, owner, card, 2);
    expect(lots()).toHaveLength(10);
    expect(lots().at(-1)?.kind).toBe(herb);
    expect(park()).toMatchObject({ cash: 0, starterPaddock: null });
  });

  it('also warns through Lots, allows the paid choice and explains why the grant cannot fit', async () => {
    almostFull();
    const s = fakeSelect({ user: owner, customId: `park:build:${owner}:${parkControlKey(ctx, owner)}`, values: [herb], options: [herb] });
    await routeInteraction(ctx, testRegistry, s.asInteraction());
    const card = JSON.parse(JSON.stringify(s.replies[0]));
    expect(card.embeds[0].description).toContain('final slot');
    expect(card.components[0].components).toHaveLength(3);
    for (const item of card.components[0].components) expect(item.custom_id.length).toBeLessThanOrEqual(100);
    const before = park().cash;
    const id = card.components[0].components[0].custom_id;
    const click = fakeButton({ user: owner, customId: id });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    expect(lots()).toHaveLength(10);
    expect(park()).toMatchObject({ cash: before - 2_000, starterPaddock: carn });
    const claim = fakeCommand({ user: owner, name: 'park', sub: 'claim-paddock' });
    await routeInteraction(ctx, testRegistry, claim.asInteraction());
    expect(replyText(claim.replies[0])).toContain('no further slots');
    expect(hubView(ctx, owner).find(s => s.id === 'starter-paddock')?.text).toContain('no further slots');
  });

  it('blocks a previously unwarned purchase if the free paddock becomes available', async () => {
    almostFull();
    ctx.db.update(schema.users).set({ starterPaddock: 'awaiting_hatch' }).run();
    const card = await preview(herb);
    expect(JSON.stringify(card)).not.toContain('final slot');
    ctx.db.update(schema.users).set({ starterPaddock: carn }).run();
    const before = park().cash;
    const stale = await confirmLot(ctx, owner, card);
    expect(replyText(stale.replies[0])).toContain('fresh quote');
    expect(lots()).toHaveLength(9);
    expect(park().cash).toBe(before);
  });

  it('does not warn for the free build itself or for a temporary cap', async () => {
    ctx.db.update(schema.users).set({ starterPaddock: carn }).run();
    buildLot(ctx, owner, herb);
    buildLot(ctx, owner, herb);
    expect(JSON.stringify(await preview(herb))).not.toContain('final slot');
    ctx.db.update(schema.users).set({ ratingHighWater: 950 }).run();
    for (let i = 2; i < 9; i++) buildLot(ctx, owner, herb);
    const free = await preview(carn);
    expect(JSON.stringify(free)).not.toContain('final slot');
    await confirmLot(ctx, owner, free);
    expect(park().starterPaddock).toBeNull();
  });
});
