import { describe, it, expect, beforeEach } from 'vitest';
import { MessageFlags } from 'discord.js';
import { makeCtx, fakeButton, fakeCommand, testRegistry } from './harness.js';
import { adminReset } from '../src/modules/admin/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { routeInteraction } from '../src/core/router.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { schema } from '../src/core/db/index.js';
import { ALL_MODULES } from '../src/core/module-list.js';

let ctx: ReturnType<typeof makeCtx>;
// makeCtx's default config carries `modules: {}`, and hubView gates every control it mints
// for another module on that module's flag — so the default would render this end-to-end
// card with no Incubate button and the case below would stop being end-to-end. Derived from
// ALL_MODULES so a module added later is enabled here without anyone remembering to.
beforeEach(() => {
  ctx = makeCtx({
    config: {
      token: 't', clientId: 'c', databasePath: ':memory:', ownerId: 'owner',
      modules: Object.fromEntries(ALL_MODULES.map((m) => [m.name, true])),
    },
  });
});

describe('/hub', () => {
  it('routes through the real registry and answers ephemerally', async () => {
    // routeInteraction, never hubModule.commands[0].execute: findCommand missing would
    // make the router fall through in SILENCE, and a direct call cannot see that.
    const i = fakeCommand({ name: 'hub', user: 'u1' });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    expect(i.replies, 'the /hub command answered nothing').toHaveLength(1);
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });

  it('opens a priced first dig from the Hub without spending until confirmed', async () => {
    const i = fakeCommand({ name: 'hub', user: 'new-player' });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    const id = 'exp:again:new-player:coastal_dig:first';
    expect(JSON.stringify(i.replies[0])).toContain(id);
    const b = fakeButton({ customId: id, user: 'new-player', componentIds: [id] });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    const confirm = JSON.stringify(b.replies[0]).match(/exp:firstsend:new-player:coastal_dig:\d+:1,0:\d+:[A-Za-z0-9_-]+/)![0];
    const cash = () => ctx.db.select().from(schema.users).get()!.cash;
    expect(cash()).toBe(500);
    expect(ctx.db.select().from(schema.expeditions).all()).toHaveLength(0);
    const send = fakeButton({ customId: confirm, user: 'new-player', componentIds: [confirm] });
    await routeInteraction(ctx, testRegistry, send.asInteraction());
    expect(cash()).toBe(500 - Number(confirm.split(':')[4]));
    expect(ctx.db.select().from(schema.expeditions).all()).toHaveLength(1);
    const next = fakeCommand({ name: 'hub', user: 'new-player' });
    await routeInteraction(ctx, testRegistry, next.asInteraction());
    expect(JSON.stringify(next.replies[0])).not.toContain(id);
    const expedition = ctx.db.select().from(schema.expeditions).get()!;
    ctx.setNow(expedition.returnsAt);
    const claim = fakeCommand({ name: 'expedition', sub: 'claim', user: 'new-player' });
    await routeInteraction(ctx, testRegistry, claim.asInteraction());
    const beforeReplay = cash();
    const replay = fakeButton({ customId: confirm, user: 'new-player', componentIds: [confirm] });
    await routeInteraction(ctx, testRegistry, replay.asInteraction());
    expect(JSON.stringify(replay.replies[0])).toContain('first dig already started');
    expect(cash()).toBe(beforeReplay);
    expect(ctx.db.select().from(schema.expeditions).all()).toHaveLength(1);
  });

  it.each(['reset','delete'])('refuses a first-dig quote from before a same-instant %s', async operation => {
    ctx.setNow(9 * 86_400_000);
    getOrCreateUser(ctx, 'new-player', 'Player');
    const open = fakeButton({ customId: 'exp:again:new-player:coastal_dig:first', user: 'new-player' });
    await routeInteraction(ctx, testRegistry, open.asInteraction());
    const id = JSON.stringify(open.replies[0]).match(/exp:firstsend:new-player:coastal_dig:200:1,0:900000:[A-Za-z0-9_-]+/)![0];
    if (operation === 'reset') adminReset(ctx, 'new-player');
    else {
      expect(resolveDeletion(ctx, 'new-player', beginDeletion(ctx, 'new-player')!, true)).toBe('deleted');
      getOrCreateUser(ctx, 'new-player', 'Replacement');
    }
    const click = fakeButton({ customId: id, user: 'new-player' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    expect(JSON.stringify(click.replies[0])).toContain('park changed');
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(500);
    expect(ctx.db.select().from(schema.expeditions).all()).toHaveLength(0);
  });

  it('refuses an outdated first-trip duration even when the price still matches', async () => {
    ctx.setNow(9 * 86_400_000);
    getOrCreateUser(ctx, 'new-player', 'New player');
    // Simulates a site rebalance that changed duration alone after the player opened the card.
    const previous = `exp:firstsend:new-player:coastal_dig:200:1,0:600000:${parkControlKey(ctx, 'new-player')}`;
    const click = fakeButton({ customId: previous, user: 'new-player', componentIds: [previous] });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    expect(JSON.stringify(click.replies[0])).toContain('trip time changed');
    expect(ctx.db.select().from(schema.users).get()!.cash).toBe(500);
    expect(ctx.db.select().from(schema.expeditions).all()).toHaveLength(0);
  });

  it('refuses the opening dig when the quoted fee changes before confirmation', async () => {
    const midnight = 10 * 86_400_000;
    ctx.setNow(midnight - 1);
    const i = fakeCommand({ name: 'hub', user: 'new-player' });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    const openId = JSON.stringify(i.replies[0]).match(/exp:again:new-player:coastal_dig:first/)![0];
    const open = fakeButton({ customId: openId, user: 'new-player' });
    await routeInteraction(ctx, testRegistry, open.asInteraction());
    const confirm = JSON.stringify(open.replies[0]).match(/exp:firstsend:new-player:coastal_dig:200:1,0:900000:[A-Za-z0-9_-]+/)![0];
    ctx.setNow(midnight);
    const click = fakeButton({ customId: confirm, user: 'new-player' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    expect(JSON.stringify(click.replies[0])).toContain('400 cash now');
    expect(ctx.db.select().from(schema.users).get()!.cash).toBe(500);
    expect(ctx.db.select().from(schema.expeditions).all()).toHaveLength(0);
  });

  it('mints the users row for a first-time caller rather than throwing', () => {
    // toClockDinos does `.get()!` on the users row, so every read the hub will grow in
    // later tasks throws a TypeError for a player with no row. getOrCreateUser first is
    // what makes those reads safe, and this is the case that pins the ordering.
    const i = fakeCommand({ name: 'hub', user: 'brand-new' });
    return routeInteraction(ctx, testRegistry, i.asInteraction()).then(() => {
      const row = ctx.db.select().from(schema.users).all()
        .find((u) => u.discordId === 'brand-new');
      expect(row, 'no users row was minted for a first-time /hub caller').toBeTruthy();
    });
  });

  it('renders the real card with service, ranking and rendering joined end-to-end', async () => {
    // Seed something visible: an un-incubated egg. The hub lists such eggs as 'eggs-idle'
    // with a text field, and offers an Incubate button.
    getOrCreateUser(ctx, 'u1', 'U1');
    ctx.db.insert(schema.eggs).values({
      userId: 'u1', rarity: 'common', source: 'shop', obtainedAt: 0,
    }).run();
    const i = fakeCommand({ name: 'hub', user: 'u1' });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    expect(i.replies).toHaveLength(1);
    const reply = i.replies[0] as {
      flags?: number;
      embeds?: Array<{ toJSON?: () => unknown; fields?: Array<{ value: string }> }>;
      components?: Array<{ toJSON?: () => unknown; components: Array<{ custom_id?: string; customId?: string; label: string }> }>;
    };
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    // Embeds and components may be EmbedBuilder/ActionRowBuilder objects with toJSON methods
    const embed = reply.embeds?.[0];
    const embedObj = (embed && typeof (embed as { toJSON?: unknown }).toJSON === 'function'
      ? (embed as { toJSON(): unknown }).toJSON()
      : embed) as { fields?: Array<{ value: string }> };
    const embedText = embedObj?.fields?.map((f) => f.value).join('\n') ?? '';
    expect(embedText, 'embed must contain egg-related text').toMatch(/egg/i);
    // Assert the components include the Refresh button — proof that service, ranking
    // and rendering are actually joined up
    const components = reply.components ?? [];
    let refreshButton: { custom_id?: string; customId?: string; label: string } | undefined;
    for (const row of components) {
      const rowObj = (row && typeof (row as { toJSON?: unknown }).toJSON === 'function'
        ? (row as { toJSON(): unknown }).toJSON()
        : row) as { components: Array<{ custom_id?: string; customId?: string; label: string }> };
      refreshButton = rowObj?.components?.find((c) =>
        (c.custom_id?.startsWith('hub:refresh:') || c.customId?.startsWith('hub:refresh:')));
      if (refreshButton) break;
    }
    expect(refreshButton, 'hub reply must have the Refresh button').toBeTruthy();
    expect(refreshButton!.label).toContain('Refresh');
    // And the cross-module control the seeded egg earns, which the Refresh button alone
    // would not prove: hub:refresh is minted unconditionally by hubCardPayload, so a card
    // whose ranked action row never rendered at all still carries it.
    const allButtons = components.flatMap((row) => {
      const rowObj = (row && typeof (row as { toJSON?: unknown }).toJSON === 'function'
        ? (row as { toJSON(): unknown }).toJSON()
        : row) as { components: Array<{ custom_id?: string; customId?: string; label: string }> };
      return rowObj?.components ?? [];
    });
    expect(
      allButtons.some((c) => (c.custom_id ?? c.customId ?? '').startsWith('hatch:inc:')),
      'the idle egg earned no Incubate button',
    ).toBe(true);
  });
});
