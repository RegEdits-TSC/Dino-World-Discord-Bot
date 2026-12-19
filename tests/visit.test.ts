import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import { makeCtx, fakeButton, fakeCommand, fakeSelect, testRegistry } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { setMotto, setFeaturedDino } from '../src/modules/park/showcase.js';
import { gatewayGuild, shareId } from './leaderboard-guild.js';
import { setTourSharing, nextInRing, type VisitPayload } from '../src/modules/park/visit.js';
import { routeInteraction } from '../src/core/router.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import * as renderer from '../src/core/render/client.js';
import { adminReset } from '../src/modules/admin/service.js';
import { renderParkPng } from '../src/core/render/draw.js';
import { buildParkSnapshot } from '../src/modules/park/snapshot.js';
import { parkModule } from '../src/modules/park/index.js';

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx(); });

const player = (id: string, rating: number) => {
  getOrCreateUser(ctx, id, id.toUpperCase());
  ctx.db.update(schema.users).set({ parkRating: rating }).where(eq(schema.users.discordId, id)).run();
};

const share = (id: string, guild = 'g') => setTourSharing(ctx, guild, id, shareId());

describe('server tour order and consent', () => {
  it('starts empty and ranks only explicitly shared, positive-rated parks in the current server', () => {
    player('b', 500); player('a', 500); player('c', 900); player('empty', 0); player('other', 1000);
    expect(nextInRing(ctx, 'g')).toBeNull();
    share('other', 'other-server');
    for (const id of ['b', 'a', 'c', 'empty']) share(id);
    expect(nextInRing(ctx, 'g')).toBe('c');
    expect(nextInRing(ctx, 'g', 'c')).toBe('a');
    expect(nextInRing(ctx, 'g', 'a')).toBe('b');
    expect(nextInRing(ctx, 'g', 'b')).toBe('c');
    expect(nextInRing(ctx, 'other-server', 'other')).toBeNull();
    setTourSharing(ctx, 'g', 'c', null);
    expect(nextInRing(ctx, 'g', 'c')).toBe('a');
  });

  it('lets a passer-by browse without creating a park and shares only by an explicit local choice', async () => {
    const invoke = async (user: string, guild?: string, action?: string) => {
      const i = fakeCommand({ name: 'park', sub: 'tour', user, guild, options: action ? {action} : {} });
      await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
      return JSON.stringify(i.replies);
    };
    player('a', 300);
    expect(await invoke('a', undefined, 'share')).toContain('in a server');
    expect(await invoke('viewer', 'g', 'share')).toContain('Open your own park');
    expect(await invoke('viewer', 'g')).toContain('No rated parks');
    await invoke('a', 'g', 'share'); await invoke('a', 'g', 'share');
    await invoke('a', 'other', 'share');
    expect(await invoke('viewer', 'g')).toContain('Park grounds');
    await invoke('a', 'g', 'unshare');
    expect(nextInRing(ctx, 'g')).toBeNull();
    expect(nextInRing(ctx, 'other')).toBe('a');
    // Withdrawal stays available even when the owner no longer has access to that guild.
    expect(await invoke('a', undefined, 'unshare_all')).toContain('off every server');
    expect(nextInRing(ctx, 'other')).toBeNull();
    expect(ctx.db.select().from(schema.users).all().map(row => row.discordId)).toEqual(['a']);
  });
});

describe('showcases after server departure', () => {
  const early = Date.UTC(2026, 0, 1);
  const rejoin = Date.UTC(2026, 11, 5);
  const dispatch = async (i: ReturnType<typeof fakeCommand>, guild: ReturnType<typeof gatewayGuild>) => {
    Object.assign(i.asInteraction(), { guild });
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    return JSON.stringify(i.replies);
  };

  it('skips a departed park, preserves other servers and requires a fresh Share after a missed departure', async () => {
    player('a', 500); player('b', 300);
    share('a'); share('b'); share('a', 'other');
    const joined = new Map([['b', early]]);
    const guild = gatewayGuild('g', async ({ user }) => new Map(user.filter(id => joined.has(id))
      .map(id => [id, { guild: { id: 'g' }, joinedTimestamp: joined.get(id)! }])));
    const tour = fakeCommand({ name: 'park', sub: 'tour', user: 'visitor', guild: 'g' });
    expect(await dispatch(tour, guild)).toContain('Park grounds');
    expect(nextInRing(ctx, 'g')).toBe('b');
    expect(nextInRing(ctx, 'other')).toBe('a');

    share('a'); // Simulate a bot restart that missed the departure.
    joined.set('a', rejoin);
    const direct = () => fakeCommand({ name: 'park', sub: 'view', options: { user: { id: 'a' } }, user: 'visitor', guild: 'g' });
    expect(await dispatch(direct(), guild)).not.toContain('Park grounds');
    const again = fakeCommand({ name: 'park', sub: 'tour', options: { action: 'share' },
      user: 'a', guild: 'g', createdTimestamp: rejoin + 1 });
    await dispatch(again, guild);
    expect(await dispatch(direct(), guild)).toContain('Park grounds');
  });

  it('omits the Next button on public and private cards if the only other owner left', async () => {
    player('a', 500); player('b', 300); share('a');
    const guild = gatewayGuild('g', async () => new Map([['a', { guild: { id: 'g' }, joinedTimestamp: early }]]));
    const post = fakeCommand({ name: 'park', sub: 'showcase', user: 'a', guild: 'g' });
    const direct = fakeCommand({ name: 'park', sub: 'view', user: 'visitor', guild: 'g', options: { user: { id: 'a' } } });
    for (const view of [post, direct]) {
      share('b');
      expect(await dispatch(view, guild)).toContain('Park grounds');
      expect(view.replies[0]).toMatchObject({ components: [] });
    }
  });

  it.each(['reorder', 'replace'])('uses current ranking but rejects replacement grants during acknowledgement (%s)', async change => {
    player('a', 500); player('b', 300); share('a'); share('b');
    setMotto(ctx, 'b', 'Fern Hollow');
    const tour = fakeCommand({ name: 'park', sub: 'tour', user: 'visitor', guild: 'g' });
    const i = tour.asChatInput();
    const defer = i.deferReply.bind(i);
    i.deferReply = ((opts: Parameters<typeof defer>[0]) => {
      player('b', 600);
      if (change === 'replace') share('a');
      return defer(opts);
    }) as typeof i.deferReply;
    await routeInteraction(ctx, testRegistry, i, dailyRouterHooks);
    if (change === 'reorder') expect(JSON.stringify(tour.replies)).toContain('Fern Hollow');
    else expect(tour.replies[0]).toMatchObject({ embeds: [], components: [] });
  });

  it('gives membership verification a fresh deadline after a delayed render failure', async () => {
    player('a', 500); share('a');
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    const map = vi.spyOn(renderer, 'renderPark').mockImplementationOnce(async () => {
      clock.mockReturnValue(15_000);
      throw new Error('synthetic render timeout');
    });
    try {
      const tour = fakeCommand({ name: 'park', sub: 'tour', user: 'visitor', guild: 'g' });
      await routeInteraction(ctx, testRegistry, tour.asInteraction(), dailyRouterHooks);
      expect(map).toHaveBeenCalledOnce();
      expect(JSON.stringify(tour.replies)).toContain('Park grounds');
    } finally { map.mockRestore(); clock.mockRestore(); }
  });

  it('reaches the next batch when 25 higher-rated owners have unknown membership dates', async () => {
    for (let n = 0; n < 25; n++) {
      player(String(n), 500); share(String(n));
    }
    player('available', 300); share('available'); setMotto(ctx, 'available', 'Fern Hollow');
    const guild = gatewayGuild('g', async ({ user }) => new Map(user
      .map(id => [id, { guild: { id: 'g' }, joinedTimestamp: id === 'available' ? early : null }])));
    const tour = fakeCommand({ name: 'park', sub: 'tour', user: 'visitor', guild: 'g' });
    expect(await dispatch(tour, guild)).toContain('Fern Hollow');
    expect(ctx.db.select().from(schema.parkTourShares).all()).toHaveLength(26);
  });

  it.each([true, false])('rechecks the owner alone if a later successor batch fails (present %s)', async present => {
    player('owner', 800); share('owner');
    for (let n = 0; n < 26; n++) { player(String(n), 500); share(String(n)); }
    const sizes: number[] = [];
    const guild = gatewayGuild('g', async ({ user }) => {
      sizes.push(user.length);
      if (sizes.length === 2) throw new Error('synthetic timeout');
      if (sizes.length === 3 && !present) return new Map();
      return new Map(user.map(id => [id, { guild: { id: 'g' }, joinedTimestamp: id === 'owner' ? early : null }]));
    });
    const direct = fakeCommand({ name: 'park', sub: 'view', options: { user: { id: 'owner' } }, user: 'visitor', guild: 'g' });
    const result = await dispatch(direct, guild);
    expect(sizes).toEqual([26, 2, 1]);
    expect(result.includes('Park grounds')).toBe(present);
    expect(direct.replies[0]).toMatchObject({ components: [] });
  });

  it('reloads global scores after Discord verification so a removed player stays off the post', async () => {
    player('retired', 500); share('retired');
    ctx.config.modules.park = true;
    const guild = gatewayGuild('g', async () => {
      ctx.db.delete(schema.foodInventory).run();
      ctx.db.delete(schema.users).where(eq(schema.users.discordId, 'retired')).run();
      return new Map([['retired', { guild: { id: 'g' }, joinedTimestamp: early }]]);
    });
    const board = fakeCommand({ name: 'top', user: 'viewer', guild: 'g', options: { metric: 'rating', scope: 'global' } });
    const result = await dispatch(board, guild);
    expect(result).toContain('No players yet');
    expect(result).not.toMatch(/retired/i);
  });

  it('withholds visits on outage or unknown join date without erasing the grant', async () => {
    player('a', 500); share('a');
    const old = ctx.db.select().from(schema.parkTourShares).get();
    const guilds = [
      gatewayGuild('g', async () => { throw new Error('timeout'); }),
      gatewayGuild('g', async () => new Map([['a', { guild: { id: 'g' }, joinedTimestamp: null }]])),
    ];
    for (const guild of guilds) {
      const visit = fakeButton({ customId: 'top:global:g:a', user: 'viewer', guild: 'g' });
      ctx.config.modules.park = true;
      expect(await dispatch(visit, guild)).toContain('try again');
      expect(ctx.db.select().from(schema.parkTourShares).get()).toEqual(old);
    }
  });

  it('cancels a public post on departure and never prunes a replacement Share', async () => {
    player('a', 500); share('a');
    const fresh = shareId(rejoin + 1);
    const guild = gatewayGuild('g', async () => {
      setTourSharing(ctx, 'g', 'a', fresh);
      return new Map();
    });
    const post = fakeCommand({ name: 'park', sub: 'showcase', user: 'a', guild: 'g' });
    const remove = vi.fn();
    Object.assign(post.asInteraction(), { deleteReply: remove });
    expect(await dispatch(post, guild)).not.toContain('Park grounds');
    expect(remove).toHaveBeenCalledOnce();
    expect(post.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(ctx.db.select().from(schema.parkTourShares).get()?.grantId).toBe(fresh);
  });

  it('keeps leaderboard scores but hides old Visit buttons after rejoining and enrolling again', async () => {
    player('a', 500); share('a');
    ctx.db.insert(schema.lots).values({ userId: 'a', type: 'paddock', kind: 'herbivore_paddock', name: 'Meadow' }).run();
    ctx.config.modules.park = true;
    ctx.db.insert(schema.leaderboardMembers).values({ userId: 'a', guildId: 'g', discordJoinedAt: rejoin }).run();
    const guild = gatewayGuild('g', async () => new Map([['a', { guild: { id: 'g' }, joinedTimestamp: rejoin }]]));
    for (const scope of ['global', 'server']) {
      const board = fakeCommand({ name: 'top', user: 'viewer', guild: 'g', options: { metric: 'rating', scope } });
      const result = await dispatch(board, guild);
      expect(board.deferOpts).toHaveLength(1);
      expect(result).toContain('A — 0.09');
      expect(result).not.toContain('Visit #');
    }
    for (const prefix of ['local', 'global']) {
      const visit = fakeButton({ customId: `top:${prefix}:g:a`, user: 'visitor', guild: 'g' });
      expect(await dispatch(visit, guild)).not.toContain('Park grounds');
    }
  });
});

describe('private owner dashboard and deliberate showcase post', () => {
  const dispatch = (i: ReturnType<typeof fakeCommand>) =>
    routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);

  it('keeps the roster and every editing receipt private, even in a shared park', async () => {
    player('a', 300); share('a');
    const dino = ctx.db.insert(schema.dinos).values({
      userId: 'a', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0,
    }).returning().get().id;
    const check = async (name: string, sub: string, options: Record<string, string | number>, expected: string) => {
      const cmd = fakeCommand({ user: 'a', guild: 'g', name, sub, options });
      await dispatch(cmd);
      expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(JSON.stringify(cmd.replies[0])).toContain(expected);
    };
    await check('park', 'rename', { name: 'Willow Park' }, 'Willow Park');
    await check('park', 'motto', { text: 'Welcome home' }, 'Welcome home');
    await check('dino', 'rename', { dino, nickname: 'Clove' }, 'Clove');
    await check('park', 'feature', { dino }, 'Triceratops');
    await check('dino', 'list', {}, 'Clove');
    await check('park', 'feature', {}, 'cleared');
    await check('park', 'motto', {}, 'cleared');
    await check('dino', 'rename', { dino }, 'cleared');
  });

  it('keeps both ways of opening your own dashboard private, even after sharing', async () => {
    player('a', 300); share('a');
    for (const explicitSelf of [false, true]) {
      const view = fakeCommand({ name: 'park', sub: 'view', user: 'a', guild: 'g',
        options: explicitSelf ? { user: { id: 'a' } } : {} });
      await dispatch(view);
      expect(view.deferOpts).toEqual([{ flags: MessageFlags.Ephemeral }]);
      expect(JSON.stringify(view.replies[0])).toContain('park:collect');
    }
  });

  it('refuses public dashboard controls and old quotes before any progress or balance changes', async () => {
    player('a', 300);
    const changes = () => ctx.db.$client.prepare('SELECT total_changes() AS n').get();
    const before = changes();
    const clicks = [
      ...['dinos:a:2', 'tab:a:animals', 'tab:a:park', 'feedall:a', 'construct:a:visitor_center:0', 'upgyes:a:1:1', 'buildno:a', 'upgno:a',
        'goto:roster:a', 'goto:landmark:a', 'goto:guests:a']
        .map(id => fakeButton({ customId: `park:${id}`, user: 'a', guild: 'g', ephemeral: false })),
      fakeButton({ customId: 'hub:open:a', componentIds: ['park:collect', 'hub:open:a'], user: 'a', guild: 'g', ephemeral: false }),
      fakeButton({ customId: 'park:collect', user: 'spectator', guild: 'g', ephemeral: false }),
      ...['build', 'upgrade'].map(action => fakeSelect({ customId: `park:${action}:a`, values: ['1'],
        user: 'a', guild: 'g', ephemeral: false })),
    ];
    for (const click of clicks) {
      await dispatch(click);
      expect(click.replies).toEqual([{ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') }]);
      expect(click.deferOpts).toEqual([]);
    }
    expect(changes()).toEqual(before);
  });

  it('posts only the invoking owner’s local showcase, without pings or daily progress', async () => {
    player('a', 300); share('a');
    setMotto(ctx, 'a', 'Visit Willow Park');
    const changes = () => ctx.db.$client.prepare('SELECT total_changes() AS n').get();
    const before = changes();
    for (const [user, guild] of [['a', undefined], ['a', 'other'], ['spectator', 'g']] as const) {
      const denied = fakeCommand({ name: 'park', sub: 'showcase', user, guild });
      await dispatch(denied);
      expect(denied.deferOpts).toEqual([]);
      expect(denied.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(denied.replies[0]).not.toHaveProperty('embeds');
    }
    const render = vi.spyOn(renderer, 'renderPark').mockImplementationOnce(async snapshot => renderParkPng(snapshot));
    try {
      const posted = fakeCommand({ name: 'park', sub: 'showcase', user: 'a', guild: 'g' });
      await dispatch(posted);
      expect(posted.deferOpts).toEqual([{}]);
      expect(posted.replies).toHaveLength(1);
      expect(posted.replies[0]).toMatchObject({ allowedMentions: { parse: [] }, components: [] });
      const card = posted.replies[0] as VisitPayload;
      expect(card.embeds[0].toJSON()).toMatchObject({ description: 'Visit Willow Park',
        footer: { text: expect.stringContaining('/park view') }, image: { url: 'attachment://park.png' } });
      expect(card.embeds[0].toJSON().fields?.map(field => field.name)).toEqual(['Park rating', 'Park grounds']);
      expect(render.mock.calls[0][0].cash).toBeNull();
      expect(changes()).toEqual(before);
    } finally { render.mockRestore(); }
  });

  it('opens the posted Next park button separately for each guest in the sharing server', async () => {
    player('a', 300); share('a');
    player('b', 200); share('b');
    const post = fakeCommand({ name: 'park', sub: 'showcase', user: 'a', guild: 'g' });
    await dispatch(post);
    const card = post.replies[0] as VisitPayload;
    const button = card.components[0].toJSON().components[0];
    if (!('custom_id' in button)) throw new Error('Missing tour button');
    for (const user of ['first', 'second']) {
      const next = fakeButton({ customId: button.custom_id, user, guild: 'g', ephemeral: false });
      await dispatch(next);
      expect(next.deferOpts).toEqual([{ kind: 'reply', flags: MessageFlags.Ephemeral }]);
      expect(JSON.stringify(next.replies)).toContain('park:tour:g:b');
    }
    const elsewhere = fakeButton({ customId: button.custom_id, user: 'first', guild: 'other', ephemeral: false });
    await dispatch(elsewhere);
    expect(elsewhere.replies[0]).not.toHaveProperty('embeds');
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(2);
  });

  it('removes the public placeholder if the original grant is withdrawn during rendering', async () => {
    player('a', 300); share('a');
    const render = vi.spyOn(renderer, 'renderPark').mockImplementationOnce(async () => {
      setTourSharing(ctx, 'g', 'a', null);
      share('a');
      return Buffer.from('old map');
    });
    try {
      const post = fakeCommand({ name: 'park', sub: 'showcase', user: 'a', guild: 'g' });
      const remove = vi.fn();
      Object.assign(post.asInteraction(), { deleteReply: remove });
      await dispatch(post);
      expect(remove).toHaveBeenCalledOnce();
      expect(post.replies).toEqual([{ flags: MessageFlags.Ephemeral, content: expect.stringContaining('sharing changed') }]);
    } finally { render.mockRestore(); }
  });
});

describe('server showcase', () => {
  async function named(user: string, guild?: string) {
    const i = fakeCommand({ name: 'park', sub: 'view', user: 'viewer', guild, options: { user: { id: user } } });
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    return i;
  }

  it('requires local consent for a named visit, including an unrated park; hides whether a withheld park exists', async () => {
    player('a', 0); share('a', 'g');
    const allowed = await named('a', 'g');
    expect(allowed.deferOpts).toEqual([{ flags: MessageFlags.Ephemeral }]);
    expect(JSON.stringify(allowed.replies)).toContain('Park grounds');
    for (const guild of [undefined, 'elsewhere']) {
      expect((await named('a', guild)).replies).toEqual((await named('missing', guild)).replies);
    }
    setTourSharing(ctx, 'g', 'a', null);
    expect(JSON.stringify((await named('a', 'g')).replies)).not.toContain('embeds');
  });

  it('drops the old map, motto and featured portrait if the owner changes them while rendering', async () => {
    player('a', 300); share('a'); setMotto(ctx, 'a', 'Withdrawn motto');
    const d = ctx.db.insert(schema.dinos).values({userId: 'a', speciesId: 'triceratops', nickname: 'Withdrawn animal',
      hunger: 100, lastFedAt: 0, hatchedAt: 0}).returning().get();
    setFeaturedDino(ctx, 'a', d.id);
    const render = vi.spyOn(renderer, 'renderPark').mockImplementationOnce(async () => {
      setMotto(ctx, 'a', null);
      setFeaturedDino(ctx, 'a', null);
      ctx.db.update(schema.users).set({parkName: 'New name'}).where(eq(schema.users.discordId, 'a')).run();
      return Buffer.from('old map');
    });
    try {
      const card = (await named('a', 'g')).replies[0] as VisitPayload;
      expect(JSON.stringify(card)).toContain('New name');
      expect(JSON.stringify(card)).not.toContain('Withdrawn');
      expect(card.files).toBeUndefined();
    } finally { render.mockRestore(); }
  });

  it('shows the named featured animal, motto, and layout and omits owner information from the text and rendered PNG', async () => {
    player('a', 300); share('a'); setMotto(ctx, 'a', 'Welcome to Willow Park');
    const lot = ctx.db.insert(schema.lots).values({ userId: 'a', type: 'paddock', kind: 'herbivore_paddock', name: 'Meadow' }).returning().get();
    const d = ctx.db.insert(schema.dinos).values({ userId: 'a', lotId: lot.id, speciesId: 'triceratops', nickname: 'Willow',
      hunger: 100, lastFedAt: 0, hatchedAt: 0 }).returning().get();
    setFeaturedDino(ctx, 'a', d.id);
    const ownerBefore = renderParkPng(buildParkSnapshot(ctx, 'a'));
    const render = vi.spyOn(renderer, 'renderPark').mockImplementation(async s => renderParkPng(s));
    try {
      const delivered = async () => (await named('a', 'g')).replies[0] as VisitPayload;
      const image = (card: VisitPayload) => card.files!.find(file => file.name === 'park.png')!.attachment as Buffer;
      const before = buildParkSnapshot(ctx, 'a', 'showcase');
      const visitorBefore = image(await delivered());
      ctx.db.update(schema.users).set({ cash: 987654321 }).where(eq(schema.users.discordId, 'a')).run();
      expect(image(await delivered()).equals(visitorBefore)).toBe(true);
      ctx.db.update(schema.dinos).set({ escapedAt: ctx.now() }).where(eq(schema.dinos.id, d.id)).run();
      const snapshot = buildParkSnapshot(ctx, 'a', 'showcase');
      expect(snapshot).toMatchObject({cash: null, dinoCount: 0, escapedCount: 0, lotCap: snapshot.lots.length});
      expect(snapshot.lots[0]).not.toHaveProperty('id');
      expect(renderParkPng(buildParkSnapshot(ctx, 'a')).equals(ownerBefore)).toBe(false);
      const card = await delivered();
      // Only the public score changes after the escape. No care details enter the image.
      expect(snapshot.parkRating).toBe(11);
      const normalized = { ...snapshot, parkRating: before.parkRating };
      expect(normalized).toEqual(before);
      expect(renderParkPng(normalized).equals(visitorBefore)).toBe(true);
      expect(image(card).equals(renderParkPng(snapshot))).toBe(true);
      expect(card.embeds[0].toJSON().fields![0].value).toBe('0.11');
      const description = card.files!.find(file => file.name === 'park.png')!.description;
      expect(description).toBe('Herbivore Paddock level 1.');
      render.mockRejectedValueOnce(new Error('unavailable'));
      const textOnly = (await delivered()).embeds[0].toJSON();
      expect(textOnly.image).toBeUndefined();
      expect(textOnly.fields!.find(field => field.name === 'Park grounds')!.value).toContain(description);
      expect(render.mock.calls.at(-1)![0].lots[0]).toMatchObject({ dinos: [] });
      expect(render.mock.calls.at(-1)![0].lots[0]).not.toHaveProperty('id');
      const embed = card.embeds[0].toJSON();
      expect(embed.description).toBe('Welcome to Willow Park');
      expect(embed.fields!.map(f => f.name)).toEqual(['Park rating', 'Featured dinosaur', 'Park grounds']);
      expect(embed.fields![1].value).toBe('Willow · Triceratops');
      expect(card!.files?.map(f => f.name)).toContain('triceratops.webp');
      expect(card!.components).toHaveLength(0);
      expect(JSON.stringify(card)).not.toContain('987654321');
    } finally { render.mockRestore(); }
  });
});

describe('park:tour', () => {
  const click = async (customId: string, user = 'viewer') => {
    const i = fakeButton({ customId, user, guild: 'g' });
    await parkModule.components.find((c) => c.prefix === 'park')!.execute(ctx, i.asInteraction() as never);
    return i;
  };

  it('renders the target park and advances the button', async () => {
    player('a', 300); player('b', 200); share('a'); share('b');
    const i = await click('park:tour:g:b');
    expect(JSON.stringify(i.replies[0])).toContain('park:tour:g:a');   // wrapped
  });

  it('acknowledges BEFORE rendering, and still lands the park', async () => {
    player('a', 300); player('b', 200); share('a'); share('b');
    const i = await click('park:tour:g:b');
    // Rendering first cost the interaction: renderPark's own RENDER_TIMEOUT_MS is 3000 —
    // Discord's whole initial-response window — and renders serialize process-wide, so a
    // slow one lost the i.update to 10062 and showed "This interaction failed" with no
    // park. fakeButton records deferUpdate and deferReply alike into deferOpts.
    expect(i.deferOpts).toEqual([{ kind: 'reply', flags: MessageFlags.Ephemeral }]);
    const follow = fakeButton({ customId: 'park:tour:g:a', user: 'viewer', guild: 'g' });
    const button = follow.asInteraction();
    if (!button.isButton()) throw new Error('Expected button');
    Object.assign(button.message, { flags: { has: (flag: number) => flag === MessageFlags.Ephemeral } });
    await routeInteraction(ctx, testRegistry, button, dailyRouterHooks);
    expect(follow.deferOpts).toEqual([{ kind: 'update' }]);
    expect(JSON.stringify(follow.replies)).toContain('Park grounds');
    expect((i.replies[0] as { embeds?: unknown[] }).embeds).toHaveLength(1);
  });

  it('closes legacy tour controls, other servers and all tabs after a park withdraws', async () => {
    player('a', 300); share('a', 'other');
    for (const id of ['park:tour:a', 'park:vtab:a:animals', 'park:tour:other:a', 'park:tour:g:a', 'park:tourtab:g:a:animals']) {
      const i = await click(id);
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(JSON.stringify(i.replies)).not.toContain('embeds');
    }
    share('a');
    const opened = await click('park:tour:g:origin');
    expect(JSON.stringify(opened.replies)).toContain('Park grounds');
    setTourSharing(ctx, 'g', 'a', null);
    const stale = await click('park:tourtab:g:a:animals');
    expect(JSON.stringify(stale.replies)).toMatch(/no shared showcase|current shared showcase/);
  });

  it('withholds a park withdrawn during the Discord acknowledgement', async () => {
    player('a', 300); share('a');
    const click = fakeButton({ customId: 'park:tour:g:origin', user: 'viewer', guild: 'g' });
    const i = click.asInteraction();
    if (!i.isButton()) throw new Error('Expected button');
    const defer = i.deferReply.bind(i);
    i.deferReply = ((opts: Parameters<typeof defer>[0]) => {
      setTourSharing(ctx, 'g', 'a', null);
      return defer(opts);
    }) as typeof i.deferReply;
    await routeInteraction(ctx, testRegistry, i, dailyRouterHooks);
    expect(click.replies[0]).toMatchObject({ embeds: [], components: [], attachments: [] });
  });

  it('keeps a withdrawn next owner out of a public visit while its map renders', async () => {
    player('a', 300); player('retired-owner', 200); share('a'); share('retired-owner');
    const render = vi.spyOn(renderer, 'renderPark').mockImplementationOnce(async () => {
      setTourSharing(ctx, 'g', 'retired-owner', null);
      return Buffer.from('map');
    });
    try {
      const i = fakeCommand({ name: 'park', sub: 'view', user: 'viewer', guild: 'g', options: { user: { id: 'a' } } });
      await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
      const card = i.replies[0];
      expect(render).toHaveBeenCalledOnce();
      expect(JSON.stringify(card)).not.toContain('park:tour:g:a');
      expect(JSON.stringify(card)).not.toContain('retired-owner');
      expect(JSON.stringify((await click('park:tour:g:a')).replies)).toMatch(/no shared showcase|current shared showcase/);
    } finally { render.mockRestore(); }
  });

  it('discards an old render after a reset and a new grant', async () => {
    player('a', 300); share('a'); setMotto(ctx, 'a', 'Original park');
    const render = vi.spyOn(renderer, 'renderPark').mockImplementationOnce(async () => {
      adminReset(ctx, 'a');
      player('a', 400); setMotto(ctx, 'a', 'Replacement park'); share('a');
      return Buffer.from('old map');
    });
    try {
      const result = await click('park:tour:g:origin');
      expect(render).toHaveBeenCalledOnce();
      expect(result.replies[0]).toMatchObject({ content: expect.stringContaining('no shared showcase'), embeds: [], attachments: [] });
      expect(JSON.stringify(result.replies)).not.toContain('Original park');
      expect(nextInRing(ctx, 'g')).toBe('a');
    } finally { render.mockRestore(); }
  });

  it('creates no user row for the clicker', async () => {
    player('a', 300);
    share('a');
    const viewer = fakeButton({ customId: 'park:tour:g:origin', user: 'stranger', guild: 'g' });
    await routeInteraction(ctx, testRegistry, viewer.asInteraction(), dailyRouterHooks);
    expect(JSON.stringify(viewer.replies)).toContain('Park grounds');
    // A public button must never mint an account for a passer-by. The router's own
    // touchPresence is the only writer on this path, and it updates existing rows only.
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'stranger')).get())
      .toBeUndefined();
  });

  it('answers ephemerally for a target with no park', async () => {
    player('a', 300);
    const i = await click('park:tour:g:ghost');
    expect(JSON.stringify(i.replies[0])).toMatch(/no shared showcase|current shared showcase/);
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    // The existence check runs ahead of the acknowledgement precisely so this answer can
    // stay ephemeral — deferUpdate first would have committed it to the public message.
    expect(i.deferOpts).toHaveLength(0);
  });
});
