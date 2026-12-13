import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import { makeCtx, fakeButton, fakeCommand, testRegistry } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { setMotto, setFeaturedDino } from '../src/modules/park/showcase.js';
import { setTourSharing, nextInRing, visitPayload } from '../src/modules/park/visit.js';
import { routeInteraction } from '../src/core/router.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import * as renderer from '../src/core/render/client.js';
import { adminReset } from '../src/modules/admin/service.js';
import { parkModule } from '../src/modules/park/index.js';

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx(); });

const player = (id: string, rating: number) => {
  getOrCreateUser(ctx, id, id.toUpperCase());
  ctx.db.update(schema.users).set({ parkRating: rating }).where(eq(schema.users.discordId, id)).run();
};

let grantNumber = 0;
const share = (id: string, guild = 'g') => setTourSharing(ctx, guild, id, String(++grantNumber));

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
    expect(await invoke('viewer', 'g')).toContain('park:tourtab:g:a:animals');
    await invoke('a', 'g', 'unshare');
    expect(nextInRing(ctx, 'g')).toBeNull();
    expect(nextInRing(ctx, 'other')).toBe('a');
    // Withdrawal stays available even when the owner no longer has access to that guild.
    expect(await invoke('a', undefined, 'unshare_all')).toContain('off every server');
    expect(nextInRing(ctx, 'other')).toBeNull();
    expect(ctx.db.select().from(schema.users).all().map(row => row.discordId)).toEqual(['a']);
  });
});

describe('visitPayload', () => {
  it('is null for a player with no park row', async () => {
    expect(await visitPayload(ctx, 'nobody')).toBeNull();
  });

  it('carries the target\'s showcase and no Collect button', async () => {
    player('a', 300);
    const d = ctx.db.insert(schema.dinos)
      .values({ userId: 'a', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 })
      .returning().get();
    setMotto(ctx, 'a', 'Where the big ones live');
    setFeaturedDino(ctx, 'a', d.id);
    const p = (await visitPayload(ctx, 'a', 'g'))!;
    expect(p.embeds[0].toJSON().description).toContain('Where the big ones live');
    // park:collect carries NO user id, so a viewer clicking it would collect their OWN
    // income from a message about someone else's park. It must never reach this payload.
    expect(JSON.stringify(p)).not.toContain('park:collect');
  });

  // visitPayload itself only ever renders the Park tab, which carries no Featured content —
  // Featured lives on the Animals tab. The equivalent assertion now lives in the
  // 'park:directtab animals tab' describe block below, driven through park:directtab:<target>:animals
  // rather than visitPayload directly.

  it('mints a Next park button for the next ring member', async () => {
    player('a', 300); player('b', 200); share('a'); share('b');
    const p = (await visitPayload(ctx, 'a', 'g'))!;
    expect(JSON.stringify(p)).toContain('park:tour:g:a');
    expect(JSON.stringify(p)).not.toContain('park:tour:g:b');
  });

  it('mints no Next park button when the ring is empty, but keeps the tab row', async () => {
    getOrCreateUser(ctx, 'a', 'A');   // rating 0 — has a row, not in the ring
    const p = (await visitPayload(ctx, 'a', 'g'))!;
    // components now come straight from dashboardPayload(visit: true), which always mints
    // the tab row — only the second row (Next park) is conditional on the ring having a
    // next member, so an empty ring leaves exactly one row, not zero.
    expect(p.components).toHaveLength(1);
    expect(JSON.stringify(p.components)).not.toContain('park:tour:');
    // dashboardPayload calls attach() for nothing at all any more (the featured dino's
    // thumbnail moved to the Animals tab), so `built.files` is undefined regardless of
    // whether a dino is featured — and renderPark also fails in this test environment (no
    // worker), so withParkImage never runs either. Either fact alone would leave `p.files`
    // unset; the forwarding line (`if (built.files) payload.files = built.files;` in
    // visit.ts) must still not turn an absent value into an empty array. attach()
    // deliberately never creates one (see the repo CLAUDE.md note on the three attachment
    // defects an empty-array substitution shipped); tests/hatchery.test.ts and
    // tests/notify-handlers.test.ts pin the same undefined-not-[] shape at their own
    // art-free payloads.
    expect(p.files).toBeUndefined();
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
    expect(JSON.stringify(follow.replies)).toContain('park:tourtab:g:b:animals');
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
    expect(JSON.stringify(opened.replies)).toContain('park:tourtab:g:a:animals');
    setTourSharing(ctx, 'g', 'a', null);
    const stale = await click('park:tourtab:g:a:animals');
    expect(JSON.stringify(stale.replies)).toContain('no longer available');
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
      const card = await visitPayload(ctx, 'a', 'g');
      expect(render).toHaveBeenCalledOnce();
      expect(JSON.stringify(card)).toContain('park:tour:g:a');
      expect(JSON.stringify(card)).not.toContain('retired-owner');
      expect(JSON.stringify((await click('park:tour:g:a')).replies)).toContain('no longer available');
    } finally { render.mockRestore(); }
  });

  it.each(['park:tour:g:origin', 'park:tourtab:g:a:park'])('discards an old render after a reset and a new grant (%s)', async id => {
    player('a', 300); share('a'); setMotto(ctx, 'a', 'Original park');
    const render = vi.spyOn(renderer, 'renderPark').mockImplementationOnce(async () => {
      adminReset(ctx, 'a');
      player('a', 400); setMotto(ctx, 'a', 'Replacement park'); share('a');
      return Buffer.from('old map');
    });
    try {
      const result = await click(id);
      expect(render).toHaveBeenCalledOnce();
      expect(result.replies[0]).toMatchObject({ content: expect.stringContaining('no longer available'), embeds: [], attachments: [] });
      expect(JSON.stringify(result.replies)).not.toContain('Original park');
      expect(nextInRing(ctx, 'g')).toBe('a');
    } finally { render.mockRestore(); }
  });

  it('creates no user row for the clicker', async () => {
    player('a', 300);
    share('a');
    const viewer = fakeButton({ customId: 'park:tour:g:origin', user: 'stranger', guild: 'g' });
    await routeInteraction(ctx, testRegistry, viewer.asInteraction(), dailyRouterHooks);
    expect(JSON.stringify(viewer.replies)).toContain('park:tourtab:g:a:animals');
    // A public button must never mint an account for a passer-by. The router's own
    // touchPresence is the only writer on this path, and it updates existing rows only.
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'stranger')).get())
      .toBeUndefined();
  });

  it('answers ephemerally for a target with no park', async () => {
    player('a', 300);
    const i = await click('park:tour:g:ghost');
    expect(JSON.stringify(i.replies[0])).toContain('no longer available');
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    // The existence check runs ahead of the acknowledgement precisely so this answer can
    // stay ephemeral — deferUpdate first would have committed it to the public message.
    expect(i.deferOpts).toHaveLength(0);
  });
});

describe('park:directtab animals tab', () => {
  const click = async (customId: string, user = 'viewer') => {
    const i = fakeButton({ customId, user, guild: 'g' });
    await parkModule.components.find((c) => c.prefix === 'park')!.execute(ctx, i.asInteraction() as never);
    return i;
  };

  // Moved from visitPayload's own (formerly skipped) test above: visitPayload only ever
  // renders the Park tab, which carries no Featured content — Featured lives on the
  // Animals tab, reached via park:directtab:<target>:animals.
  it('keeps the featured dino\'s file — the drop the old branch made', async () => {
    player('a', 300);
    const d = ctx.db.insert(schema.dinos)
      .values({ userId: 'a', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 })
      .returning().get();
    setFeaturedDino(ctx, 'a', d.id);
    const i = await click('park:directtab:a:animals');
    const sent = i.replies[0] as {
      embeds: Array<{ toJSON(): { thumbnail?: { url: string } } }>;
      files?: Array<{ name: string }>;
    };
    // The embed points at attachment://<archetype>-<diet>.webp; without the file it is a
    // dangling URL, which renders as a broken image and throws nothing.
    expect(sent.embeds[0].toJSON().thumbnail?.url).toBeDefined();
    expect(sent.files!.some((f) => f.name === sent.embeds[0].toJSON().thumbnail!.url.replace('attachment://', ''))).toBe(true);
  });

  // Fix-round regression test: dashboardPayload's Next park row only ever gets appended by
  // visitPayload, at the initial park:tour hop. renderTab replaces `components` wholesale
  // on every branch and, before nextParkRow was threaded through it, never re-minted this
  // row — so a tour that navigated to any tab dead-ended there, with no way to advance
  // short of re-running a command. Animals is the tab named in the fix request; the same
  // row is re-minted on Park/Lots/Prestige too, via the shared `tourRow` computed once at
  // the top of renderTab.
  it('keeps the Next park button after switching tabs, not just on the initial park:tour render', async () => {
    player('a', 300); player('b', 200); share('a'); share('b');
    // Every tab, not just Animals: each of the four builders returns a fresh components
    // array, so the tourRow push is per-branch and any one branch can lose it on its own.
    for (const tab of ['park', 'animals', 'lots', 'prestige'] as const) {
      const i = await click(`park:directtab:a:${tab}`);
      expect(JSON.stringify(i.replies[0]), tab).toContain('park:tour:g:a');
    }
  });
});

describe('visited card attention consistency', () => {
  // Fix-round regression test: visitPayload used to pass `attention: escaped` (escaped
  // dinos only) while renderTab's Park tab passed `escaped + needsAttentionCount(...)` —
  // two different numbers for the same screen depending on which entry point rendered it.
  // A carnivore dropped into an herbivore paddock is wrong-habitat but NOT escaped, so it
  // trips needsAttentionCount without moving the escaped count at all — exactly the case
  // that would have made the two entry points disagree (0 vs 1) before the fix.
  it('renders the same attention number from visitPayload and park:directtab:<target>:park', async () => {
    player('a', 300);
    const lot = ctx.db.insert(schema.lots).values({
      userId: 'a', type: 'paddock', kind: 'herbivore_paddock', name: 'Herbivore Paddock', level: 1,
    }).returning().get();
    ctx.db.insert(schema.dinos).values({
      userId: 'a', lotId: lot.id, speciesId: 'velociraptor', hunger: 100, lastFedAt: 0, hatchedAt: 0,
    }).run();

    const dinosField = (fields: Array<{ name: string; value: string }>) =>
      fields.find((f) => f.name.includes('Dinos'))!.value;

    const viaTour = (await visitPayload(ctx, 'a', 'g'))!;
    const tourValue = dinosField(viaTour.embeds[0].toJSON().fields!);
    expect(tourValue).toContain('need attention');   // sanity: the case actually trips the marker

    const b = fakeButton({ customId: 'park:directtab:a:park', user: 'viewer' });
    await parkModule.components.find((c) => c.prefix === 'park')!.execute(ctx, b.asInteraction() as never);
    const sent = b.replies[0] as { embeds: Array<{ toJSON(): { fields?: Array<{ name: string; value: string }> } }> };
    const directtabValue = dinosField(sent.embeds[0].toJSON().fields!);

    expect(directtabValue).toBe(tourValue);
  });
});
