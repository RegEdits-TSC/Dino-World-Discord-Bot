import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { dashboardPayload } from '../src/modules/park/embeds.js';
import { alertPayload } from '../src/modules/park/alert-embeds.js';
import { alertAccountKey } from '../src/modules/park/alert-record.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { hubReceiptNavigation } from '../src/modules/hub/embeds.js';
import { ActionRow, ComponentType, MessageFlags, type ButtonInteraction, type MessageActionRowComponent } from 'discord.js';
import { eq } from 'drizzle-orm';
import { makeCtx, fakeButton, fakeCommand, testRegistry } from './harness.js';
import { routeInteraction } from '../src/core/router.js';
import { getOrCreateUser, toClockDinos } from '../src/modules/park/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { schema } from '../src/core/db/index.js';
import { hungerAt, drainMsFor, escapeAt, ESCAPE_WARN_MS } from '../src/core/clock.js';

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx({ nowMs: 1_000_000 }); getOrCreateUser(ctx, 'u1', 'U1'); });

describe('Hub discovery cards', () => {
  const uid = 'u1';
  const refresh = () => `hub:refresh:${uid}:${parkControlKey(ctx, uid)}`;
  function buttons(payload: unknown) {
    type Button = { custom_id: string; label: string };
    const rows = (payload as { components: { toJSON(): { components: Button[] } }[] }).components;
    return rows.flatMap(row => row.toJSON().components);
  }

  it('expires Refresh and the original receipt return after reset, deletion and recreation', async () => {
    Object.assign(ctx.config.modules, { hub: true, daily: true, park: true });
    async function open() {
      const cmd = fakeCommand({ name: 'hub', user: uid, createdTimestamp: ctx.now() });
      await routeInteraction(ctx, testRegistry, cmd.asInteraction(), dailyRouterHooks);
      return buttons(cmd.replies[0]).find(b => b.custom_id.startsWith('hub:refresh:'))!.custom_id;
    }
    const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const click = (customId: string) => fakeButton({ customId, user: uid, guild: 'g', ephemeral: true, createdTimestamp: ctx.now() });
    async function expired(b: ReturnType<typeof fakeButton>) {
      const before = writes();
      const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
      await routeInteraction(ctx, testRegistry, b.asInteraction(), hooks);
      expect(writes()).toBe(before);
      expect(hooks.preDispatch).not.toHaveBeenCalled();
      expect(hooks.postDispatch).not.toHaveBeenCalled();
      expect(b.replyKinds).toEqual(['reply']);
      expect(b.replies[0]).toMatchObject({ content: expect.stringContaining('/hub'), flags: MessageFlags.Ephemeral });
      expect(b.replies[0]).not.toHaveProperty('components');
    }
    const id = await open();
    ctx.setNow(ctx.now() + 10);
    const valid = click(id);
    await routeInteraction(ctx, testRegistry, valid.asInteraction(), dailyRouterHooks);
    expect(valid.replyKinds).toEqual(['update']);
    expect(buttons(valid.replies[0]).map(b => b.custom_id)).toContain(id);
    const disabled = click(id);
    Object.defineProperty(disabled.asInteraction(), 'component', { value: { disabled: true } });
    await expired(disabled);
    await expired(click(id + ':extra'));
    await expired(click('hub:refresh:u1'));

    adminReset(ctx, uid);
    ctx.setNow(ctx.now() + 10);
    ctx.db.update(schema.users).set({ pendingParkCash: 325 }).run();
    // A late discovery receipt may copy only the original ID, never a replacement key.
    const claim = fakeButton({ user: uid, customId: 'exp:claim:1', componentIds: ['exp:claim:1', id], ephemeral: true });
    const back = buttons({ components: hubReceiptNavigation(claim.asInteraction() as ButtonInteraction, true).rows });
    expect(back).toEqual([expect.objectContaining({ custom_id: id, label: 'Back to Hub' })]);
    await expired(click(back[0].custom_id));
    expect(ctx.db.select().from(schema.users).get()).toMatchObject({ pendingParkCash: 325, foodOrdersAfter: null });
    const current = await open();
    expect(current).not.toBe(id);
    expect(resolveDeletion(ctx, uid, beginDeletion(ctx, uid)!, true)).toBe('deleted');
    ctx.setNow(ctx.now() + 10);
    await expired(click(current));
    expect(ctx.db.select().from(schema.users).get()).toBeUndefined();
    getOrCreateUser(ctx, uid, 'Replacement');
    ctx.setNow(ctx.now() + 10);
    await expired(click(current));
    await expired(click(id));
    expect(await open()).not.toBe(current);
  });

  it.each(['current', 'legacy', 'disabled'])('handles a real expedition claim and hatch with %s Refresh', async kind => {
    Object.assign(ctx.config.modules, { hub: true, expeditions: true, hatchery: true, park: true });
    const hub = async () => {
      const cmd = fakeCommand({ name: 'hub', user: uid });
      await routeInteraction(ctx, testRegistry, cmd.asInteraction());
      expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      return buttons(cmd.replies[0]);
    };
    const click = async (card: ReturnType<typeof buttons>, prefix: string) => {
      const componentIds = card.map(b => b.custom_id);
      const b = fakeButton({ customId: componentIds.find(id => id.startsWith(prefix))!,
        user: uid, componentIds, ephemeral: true });
      if (prefix === 'hatch:crack:') {
        const message = (b.asInteraction() as ButtonInteraction).message;
        Object.assign(message, { content: 'Fed 1 dinosaur.' });
        if (kind === 'disabled') {
          const row = message.components[componentIds.indexOf(refresh())];
          if (row.type !== ComponentType.ActionRow) throw new Error('Expected a Refresh button row');
          Object.assign(row.components[0], { disabled: true });
        }
      }
      await routeInteraction(ctx, testRegistry, b.asInteraction());
      expect(b.replyKinds).toEqual(['update']);
      return b.replies[0];
    };
    const back = async (reply: unknown) => {
      expect(buttons(reply)).toContainEqual(expect.objectContaining({ custom_id: refresh(), label: 'Back to Hub' }));
      const home = await click(buttons(reply), refresh());
      expect(home).toMatchObject({ attachments: [], content: '' });
      expect(buttons(home).find(b => b.custom_id === refresh())?.label).toContain('Refresh');
      return buttons(home);
    };
    await hub();
    await routeInteraction(ctx, testRegistry, fakeCommand({
      name: 'expedition', sub: 'start', user: uid, options: { site: 'coastal_dig' },
    }).asInteraction());
    ctx.setNow(ctx.db.select().from(schema.expeditions).get()!.returnsAt);
    const claim = await click(await hub(), 'exp:claim:');
    expect(buttons(claim).map(b => b.custom_id)).toContain(`exp:again:${uid}:coastal_dig`);
    const egg = ctx.db.select().from(schema.eggs).get()!;
    expect(buttons(claim).map(b => b.custom_id)).toContain(`hatch:inc:${uid}:${egg.id}`);
    // Incubate round-trips Discord's actual message rows and removes only the spent control.
    const inc = fakeButton({ customId: `hatch:inc:${uid}:${egg.id}`, user: uid, ephemeral: true });
    const RealRow = ActionRow as unknown as new (data: unknown) => ActionRow<MessageActionRowComponent>;
    const rows = (claim as { components: { toJSON(): unknown }[] }).components;
    Object.assign((inc.asInteraction() as ButtonInteraction).message, { components: rows.map(row => new RealRow(row.toJSON())) });
    await routeInteraction(ctx, testRegistry, inc.asInteraction());
    expect(inc.replyKinds).toEqual(['update']);
    expect((await back(inc.replies[0])).map(b => b.custom_id)).not.toContainEqual(expect.stringMatching(/^exp:claim:/));
    ctx.setNow(ctx.db.select().from(schema.eggs).get()!.hatchesAt!);
    const ready = await hub();
    if (kind === 'legacy') ready.find(b => b.custom_id === refresh())!.custom_id = 'hub:refresh:u1';
    const reveal = await click(ready, 'hatch:crack:');
    expect(reveal).toMatchObject({ content: '' });
    expect(buttons(reveal).some(b => b.custom_id.startsWith('park:assign:'))).toBe(true);
    if (kind === 'current') {
      expect((await back(reveal)).map(b => b.custom_id)).not.toContain(`hatch:crack:${egg.id}`);
    } else {
      expect(buttons(reveal).some(b => b.custom_id.startsWith('hub:refresh:'))).toBe(false);
    }
  });

  it.each(['public', 'wrong owner', 'disabled', 'ordinary', 'legacy', 'extra'])('omits the return control for %s cards', kind => {
    const customId = 'hatch:crack:1';
    const id = kind === 'wrong owner' ? refresh().replace(':u1:', ':u2:')
      : kind === 'legacy' ? 'hub:refresh:u1' : kind === 'extra' ? refresh() + ':extra' : refresh();
    const ids = kind === 'ordinary' ? [customId] : [customId, id];
    const b = fakeButton({ customId, user: uid, componentIds: ids, ephemeral: kind !== 'public' });
    expect(hubReceiptNavigation(b.asInteraction() as ButtonInteraction, kind !== 'disabled').rows).toEqual([]);
  });
});

// Mirrors tests/hub-service.test.ts's own seedHungryDino in shape (paddocked dino, fully
// fresh, then time pushed forward so hunger drains), but NOT in the elapsed time it uses.
// That fixture pushes `now` a full HUNGER_DRAIN_MS (48h) and is only ever read through
// hubView, a pure read. Here the click runs settleEscapes first (same entry sequence every
// hub component action uses), and at 48h this dino's comfort has already crossed
// ESCAPE_COMFORT (~32h) plus its 8h grace (~40h) — settleEscapes would mark it escaped
// before feedAll ever sees it, and feedAll silently excludes escaped dinos, so the
// fixture would stop being "hungry and feedable" and start being "gone". 24h leaves hunger
// genuinely below 100 while nowhere near that 40h escape instant — verified below rather
// than assumed.
const HUNGRY_NOT_ESCAPED_MS = 24 * 3_600_000;

const seedHungryDino = () => {
  const lot = ctx.db.insert(schema.lots).values({
    userId: 'u1', type: 'paddock', kind: 'herbivore_paddock', name: 'Herbivore Paddock',
  }).returning().get();
  const dino = ctx.db.insert(schema.dinos).values({
    userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0, lotId: lot.id,
  }).returning().get();
  ctx.setNow(HUNGRY_NOT_ESCAPED_MS);
  const { clockDinos, dinos } = toClockDinos(ctx, 'u1');
  const idx = dinos.findIndex((d) => d.id === dino.id);
  const c = clockDinos[idx];
  expect(hungerAt(c.hungerAtFed, c.lastFedAt, ctx.now(), drainMsFor(c.traits)), 'fixture is not actually hungry')
    .toBeLessThan(100);
  expect(escapeAt(c), 'fixture already reached its escape instant — settleEscapes would drop it as a feedAll candidate')
    .toBeGreaterThan(ctx.now());
  return dino;
};

// Mirrors tests/hub-service.test.ts's own seedAtRiskDino exactly (same lot/dino shape, same
// "one hour before the escape instant" placement). Used for the ordering-guard rehearsal
// below: unlike the hungry-but-safe fixture above, an at-risk dino changes the RENDERED
// card, not just the DB row, once fed — feeding resets hunger to 100, which pushes the
// escape instant from ~1h out to ~40h out, clear of the 12h warn window, so the
// 'dinos-at-risk' row must vanish from the re-rendered embed. A view built before the feed
// (the ordering bug Step 4 rehearses) would still be carrying it.
const seedAtRiskDino = () => {
  const lot = ctx.db.insert(schema.lots).values({
    userId: 'u1', type: 'paddock', kind: 'herbivore_paddock', name: 'Herbivore Paddock',
  }).returning().get();
  const dino = ctx.db.insert(schema.dinos).values({
    userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0, lotId: lot.id,
  }).returning().get();
  const before = toClockDinos(ctx, 'u1');
  const idx = before.dinos.findIndex((d) => d.id === dino.id);
  const at = escapeAt(before.clockDinos[idx]);
  if (at === null) throw new Error('fixture dino never crosses the escape threshold');
  ctx.setNow(at - 3_600_000);   // one hour before the escape instant — inside the 12h window
  const after = toClockDinos(ctx, 'u1');
  expect(escapeAt(after.clockDinos[idx]), 'fixture already escaped').toBeGreaterThan(ctx.now());
  expect(at - ctx.now(), 'fixture is not within the warn window').toBeLessThanOrEqual(ESCAPE_WARN_MS);
  return dino;
};

describe('What now? shortcut lifetime', () => {
  const user = 'u1';
  function account() {
    return ctx.db.select().from(schema.users).where(eq(schema.users.discordId, user)).get();
  }
  function shortcut(source: 'dashboard' | 'DM') {
    const park = parkControlKey(ctx, user)!;
    const player = account()!;
    const card = source === 'dashboard'
      ? dashboardPayload(player, 0, { park, hub: true })
      : alertPayload(user, [], { pending: 10, capHours: 8, capAt: ctx.now() }, null, ctx.now(), true,
        park, alertAccountKey(user, player.parkInstance))!;
    const id = card.components.flatMap(row => row.toJSON().components)
      .find(button => 'custom_id' in button && button.custom_id?.startsWith('hub:open:'));
    if (!id || !('custom_id' in id)) throw new Error('No What now? shortcut');
    return id.custom_id;
  }
  const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
  const click = (customId: string, dm = false) => fakeButton({
    customId, user, createdTimestamp: ctx.now(), ...(dm ? {} : { guild: 'g', ephemeral: true }),
  });
  async function expired(b: ReturnType<typeof fakeButton>) {
    const before = changes();
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    await routeInteraction(ctx, testRegistry, b.asInteraction(), hooks);
    expect(changes()).toBe(before);
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
    expect(b.replyKinds).toEqual(['reply']);
    expect(b.replies[0]).toMatchObject({ content: expect.stringContaining('/hub'), flags: MessageFlags.Ephemeral });
    expect(b.replies[0]).not.toHaveProperty('components');
  }
  beforeEach(() => {
    Object.assign(ctx.config.modules, { hub: true, daily: true });
  });

  it.each(['dashboard', 'DM'] as const)('retires %s shortcuts on repeated reset, deletion and recreation', async source => {
    const id = shortcut(source);
    const press = (key: string) => click(key, source === 'DM');
    adminReset(ctx, user);
    const afterReset = shortcut(source);
    adminReset(ctx, user);
    ctx.setNow(ctx.now() + 10);
    await expired(press(id));
    await expired(press(afterReset));
    expect(account()!.foodOrdersAfter).toBeNull();
    const fresh = press(shortcut(source));
    await routeInteraction(ctx, testRegistry, fresh.asInteraction(), dailyRouterHooks);
    expect(fresh.replyKinds).toEqual(['reply']);
    expect(fresh.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, embeds: expect.any(Array) });
    expect(account()!.foodOrdersAfter).toBe(ctx.now());
    ctx.setNow(ctx.now() + 1);
    const order = fakeCommand({ name: 'shop', sub: 'food', user, createdTimestamp: ctx.now(), options: { item: 'ferns', units: 1 } });
    await routeInteraction(ctx, testRegistry, order.asInteraction(), dailyRouterHooks);
    expect(account()!.cash).toBeLessThan(500);
    const previous = shortcut(source);
    expect(resolveDeletion(ctx, user, beginDeletion(ctx, user)!, true)).toBe('deleted');
    ctx.setNow(ctx.now() + 10);
    await expired(press(previous));
    expect(account()).toBeUndefined();
    getOrCreateUser(ctx, user, 'Replacement');
    await expired(press(previous));
    expect(account()!.foodOrdersAfter).toBeNull();
  });

  it('keeps another player and a missing source button from opening the Hub', async () => {
    const id = shortcut('dashboard');
    getOrCreateUser(ctx, 'other', 'Visitor');
    const before = changes();
    for (const b of [
      fakeButton({ customId: id, user: 'other', guild: 'g', ephemeral: true }),
      fakeButton({ customId: id, user, guild: 'g', ephemeral: true, componentIds: [] }),
    ]) {
      await routeInteraction(ctx, testRegistry, b.asInteraction(), dailyRouterHooks);
      expect(changes()).toBe(before);
      expect(b.replies.some(reply => Object.hasOwn(reply as object, 'components'))).toBe(false);
    }
  });

  it('rejects legacy, extra, disabled and public shortcuts before opening a park', async () => {
    const id = shortcut('dashboard');
    const disabled = click(id);
    Object.defineProperty(disabled.asInteraction(), 'component', { value: { disabled: true } });
    for (const b of [click('hub:open:u1'), click('hub:open:u1:', true), click(id + ':extra'), disabled,
      fakeButton({ customId: id, user, guild: 'g', ephemeral: false })]) await expired(b);
  });

  it('skips paused streak protection for an expired shortcut and allows a fresh /hub after deletion', async () => {
    ctx.config.modules.daily = false;
    const id = shortcut('DM');
    adminReset(ctx, user);
    ctx.setNow(ctx.now() + 10);
    await expired(click(id, true));
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
    resolveDeletion(ctx, user, beginDeletion(ctx, user)!, true);
    ctx.setNow(ctx.now() + 10);
    await expired(click(id, true));
    const cmd = fakeCommand({ name: 'hub', user, createdTimestamp: ctx.now() });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction());
    expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, embeds: expect.any(Array) });
    expect(account()!.foodOrdersAfter).toBe(ctx.now());
  });
});

describe('the hub component', () => {
  it('hub:open REPLIES a fresh ephemeral and never updates the clicked message', async () => {
    // It is clicked on the park card and on an alert DM. An i.update there would destroy
    // the surface the player came from.
    const b = fakeButton({ customId: `hub:open:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replies, 'hub:open answered nothing').toHaveLength(1);
    // harness.ts has no `updates` accessor — reply vs update is discriminated through the
    // parallel `replyKinds` array (all four ack methods push into the same `replies`).
    expect(b.replyKinds, 'hub:open updated the message it was clicked on').toEqual(['reply']);
    expect((b.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });

  it('enables first food purchases through the owner’s Open Hub button', async () => {
    ctx.config.modules.hub = true;
    await routeInteraction(ctx, testRegistry, fakeCommand({ name: 'park', sub: 'view', user: 'u1' }).asInteraction());
    expect(ctx.db.select().from(schema.users).get()?.foodOrdersAfter).toBeNull();
    const open = fakeButton({ customId: `hub:open:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, open.asInteraction());
    const order = fakeCommand({ name: 'shop', sub: 'food', user: 'u1', options: { item: 'ferns', units: 1 } });
    await routeInteraction(ctx, testRegistry, order.asInteraction());
    expect(ctx.db.select().from(schema.users).get()?.cash).toBeLessThan(500);
  });

  it('skips profile writes and hooks on unrecognized or unbound Hub buttons', async () => {
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    for (const [action, ids] of [['open', []], ['unknown', ['hub:unknown:u1']]] as const) {
      const b = fakeButton({ customId: `hub:${action}:u1`, user: 'u1', componentIds: [...ids] });
      await routeInteraction(ctx, testRegistry, b.asInteraction(), hooks);
    }
    expect(ctx.db.select().from(schema.users).get()?.displayName).toBe('U1');
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
  });

  it('runs the opening post hook only for the park that produced the reply', async () => {
    const hooks = { postDispatch: vi.fn() };
    const first = fakeCommand({ name: 'hub', user: 'u1', createdTimestamp: 100 });
    await routeInteraction(ctx, testRegistry, first.asInteraction(), hooks);
    expect(hooks.postDispatch).toHaveBeenCalledTimes(1);

    const later = fakeCommand({ name: 'hub', user: 'u1', createdTimestamp: 203 });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    vi.spyOn(later.asChatInput(), 'reply').mockImplementation(async () => { await pending; return {} as never; });
    const routed = routeInteraction(ctx, testRegistry, later.asInteraction(), hooks);
    adminReset(ctx, 'u1', 200);
    finish();
    await routed;
    expect(hooks.postDispatch).toHaveBeenCalledTimes(1);
  });

  it('hub:refresh UPDATES in place, shedding the previous render', async () => {
    const b = fakeButton({ customId: `hub:refresh:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replyKinds).toEqual(['update']);
    // attachments: [] sheds the previous render's uploads; content: '' clears any result
    // line a previous hub:feedall wrote above the card.
    expect((b.replies[0] as { attachments?: unknown[] }).attachments).toEqual([]);
  });

  it('refuses a click by someone who is not the owner', async () => {
    const b = fakeButton({ customId: `hub:refresh:u1:${parkControlKey(ctx, 'u1')}`, user: 'intruder' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replyKinds ?? []).not.toContain('update');
    // Indexing [0] with nothing recorded reads `undefined`, and `undefined.flags` throws a
    // TypeError that reads as a broken test rather than as the refusal never happening.
    expect(b.replies, 'the refusal answered nothing at all').toHaveLength(1);
    expect((b.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });

  it('acknowledges an unknown action instead of leaving it to time out', async () => {
    // A stale id from an older deploy lands here. deferUpdate is a silent ack; a bare
    // return paints "This interaction failed" after three seconds.
    const b = fakeButton({ customId: 'hub:whatever:u1', user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.deferOpts, 'the default arm did not acknowledge').toHaveLength(1);
    expect(b.replies).toHaveLength(0);
  });
});

describe('hub:feedall — the one proxy', () => {
  it('feeds, then UPDATES with the hub card (never the Animals tab), naming how many were fed', async () => {
    const dino = seedHungryDino();
    const b = fakeButton({ customId: `hub:feedall:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.deferOpts).toEqual([{ kind: 'update' }]);
    expect(b.replyKinds, 'hub:feedall must edit the acknowledged message').toEqual(['editReply']);
    const payload = b.replies[0] as { content?: string; embeds?: Array<{ data: { title?: string } }> };
    expect(payload.content).toMatch(/Fed 1 dino/);
    expect(JSON.stringify(payload)).toContain(`hub:refresh:u1:${parkControlKey(ctx, 'u1')}`);
    // '🧭 What now?' is the hub's own fixed title (src/modules/hub/embeds.ts); the Animals
    // tab park:feedall would otherwise render carries `${parkName} — Animals` instead. This
    // is the proof the re-render is the hub card and not a park tab wearing the hub's frame.
    expect(payload.embeds?.[0]?.data.title).toBe('🧭 What now?');
    // A repaint with no feed would also pass a bare content-shape assertion — this is what
    // actually proves the feed happened, not just that a line claims it did.
    const row = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, dino.id)).get()!;
    expect(row.lastFedAt, 'lastFedAt did not move — the dino was never actually fed').toBe(ctx.now());
  });

  it('with no food in stock, the content carries feedSkipReport\'s text, not a bare success line', async () => {
    seedHungryDino();
    ctx.db.delete(schema.foodInventory).run();
    const b = fakeButton({ customId: `hub:feedall:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    const content = (b.replies[0] as { content?: string }).content ?? '';
    expect(content, 'the bare "nothing needed feeding" line, with no skip report appended').not.toBe('Nothing needed feeding.');
    expect(content).toContain('skipped — not enough food');
    expect(content).toContain('Restock with `/shop food`.');
  });

  it('refuses a click by someone who is not the owner, exactly as hub:refresh does', async () => {
    const b = fakeButton({ customId: `hub:feedall:u1:${parkControlKey(ctx, 'u1')}`, user: 'intruder' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replyKinds ?? []).not.toContain('update');
    // Same length guard as the hub:refresh refusal above, and for the same reason.
    expect(b.replies, 'the refusal answered nothing at all').toHaveLength(1);
    expect((b.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });

  it('clicking twice in a row does not throw and does not double-charge', async () => {
    seedHungryDino();
    const first = fakeButton({ customId: `hub:feedall:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, first.asInteraction());
    const afterFirst = ctx.economy.getFoodInventory('u1');

    const second = fakeButton({ customId: `hub:feedall:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await expect(routeInteraction(ctx, testRegistry, second.asInteraction())).resolves.not.toThrow();
    const afterSecond = ctx.economy.getFoodInventory('u1');
    expect(afterSecond, 'the second click spent food a fully-fed dino no longer needed').toEqual(afterFirst);
  });

  it('the re-rendered card reflects the feed — an at-risk row it showed pre-feed must not survive into it', async () => {
    seedAtRiskDino();
    const b = fakeButton({ customId: `hub:feedall:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    const payload = b.replies[0] as { embeds?: Array<{ data: { fields?: Array<{ name: string; value: string }> } }> };
    const fieldText = (payload.embeds?.[0]?.data.fields ?? []).map((f) => f.value).join('\n');
    expect(fieldText, 'the re-rendered card still carries the pre-feed at-risk warning')
      .not.toContain('at risk of escaping');
  });
});
