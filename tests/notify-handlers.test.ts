import { eq } from 'drizzle-orm';
import { describe, it, expect } from 'vitest';
import { ChannelType, MessageFlags, EmbedBuilder, PermissionFlagsBits, AttachmentBuilder } from 'discord.js';
import { fakeButton, fakeCommand, makeCtx } from './harness.js';
import { DAY_MS } from '../src/core/clock.js';
import { Scheduler } from '../src/core/scheduler.js';
import { ModuleRegistry } from '../src/core/modules.js';
import { ALL_MODULES } from '../src/core/module-list.js';
import { routeInteraction } from '../src/core/router.js';
import { hubView } from '../src/modules/hub/service.js';
import { startExpedition } from '../src/modules/expeditions/service.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { schema } from '../src/core/db/index.js';
import { registerActivityReminders, eggHatchHandler, breedingReadyHandler, expeditionReturnHandler, clientSender, deliverNotification, sendCareDm, type Sender, type NotifyPayload } from '../src/core/notify.js';

function capture() {
  const dms: NotifyPayload[] = [];
  const sender: Sender = {
    channelSend: async () => { throw new Error('no channel configured in these tests'); },
    dmSend: async (_userId, payload) => { dms.push(payload); },
  };
  return { dms, sender };
}

const embedJson = (p: NotifyPayload | undefined) =>
  (p as { embeds?: Array<{ toJSON(): { title?: string; description?: string; image?: { url: string }; thumbnail?: { url: string } } }> })
    ?.embeds?.[0].toJSON() ?? {};
const fileNames = (p: NotifyPayload | undefined) =>
  ((p as { files?: Array<{ name?: string | null }> })?.files ?? []).map((f) => f.name);

describe('paused activities across a restart', () => {
  function fixture() {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'U1');
    const trip = startExpedition(ctx, 'u1', 'coastal_dig', null);
    const due = trip.returnsAt;
    const egg = ctx.db.insert(schema.eggs).values({ userId: 'u1', source: 'shop', rarity: 'common',
      obtainedAt: 0, incubationStartedAt: 0, hatchesAt: due }).returning().get();
    const pair = ctx.db.insert(schema.breedings).values({ userId: 'u1', parentA: 1, parentB: 2,
      rarity: 'common', startedAt: 0, readyAt: due }).returning().get();
    for (const [kind, refId] of [['egg_hatch', egg.id], ['breeding_ready', pair.id]] as const)
      ctx.scheduler.enqueue({ kind, userId: 'u1', originGuildId: null, refId, firesAt: due });
    const actions = [`hatch:crack:${egg.id}`, `exp:claim:u1:${trip.id}`, `breed:claim:${pair.id}`];
    const { sender, dms } = capture();
    function boot(modules: Record<string, boolean>) {
      const run = { ...ctx, config: { ...ctx.config, modules }, scheduler: new Scheduler(ctx.db) };
      registerActivityReminders(sender, run);
      const registry = new ModuleRegistry(ALL_MODULES, modules);
      const click = async (customId: string) => {
        const i = fakeButton({ user: 'u1', customId, ephemeral: true });
        await routeInteraction(run, registry, i.asInteraction());
        return i.replies[0];
      };
      const command = async (name: string, sub?: string) => {
        const i = fakeCommand({ user: 'u1', name, sub });
        await routeInteraction(run, registry, i.asInteraction());
        return i.replies[0];
      };
      return { run, click, command };
    }
    return { ctx, due, actions, dms, boot };
  }

  it.each([1, 2])('holds results through a %i-day pause and uses the original reminder deadline', async days => {
    const { ctx, due, actions, dms, boot } = fixture();
    const before = () => [schema.expeditions, schema.eggs, schema.breedings, schema.users, schema.timers]
      .map(table => ctx.db.select().from(table).all());
    const paid = before();
    const { run: off, click, command } = boot({ hub: true });
    expect(hubView(off, 'u1').filter(s => /paused/i.test(s.text)).map(s => s.id).sort())
      .toEqual(['waiting-breeding', 'waiting-dig', 'waiting-eggs']);
    ctx.setNow(due + days * DAY_MS);
    const paused = hubView(off, 'u1').filter(s => /paused/i.test(s.text));
    expect(paused.map(s => s.id).sort()).toEqual(['breeding-ready', 'eggs-ready', 'expedition-ready']);
    expect(paused.every(s => s.section === 'waiting' && !s.control)).toBe(true);
    expect(await off.scheduler.tick(ctx.now())).toBe(0);
    for (const id of actions) {
      expect(await click(id)).toMatchObject({ content: expect.stringMatching(/paused/i), flags: MessageFlags.Ephemeral });
    }
    for (const [name, sub] of [['expedition', 'start'], ['incubate'], ['breed', 'start']])
      expect(await command(name, sub)).toMatchObject({ content: expect.stringMatching(/paused/i), flags: MessageFlags.Ephemeral });
    expect(before()).toEqual(paid);
    expect(ctx.db.select().from(schema.alertsSent).all()).toEqual([]);
    expect(dms).toHaveLength(0);

    const privateHub = await command('hub') as { flags: number; embeds: EmbedBuilder[] };
    expect(privateHub.flags).toBe(MessageFlags.Ephemeral);
    const waiting = privateHub.embeds[0].toJSON().fields?.find(f => f.name === 'Waiting on');
    expect(waiting?.value.match(/paused/g)).toHaveLength(3);

    const { run, click: collect } = boot({ hatchery: true, expeditions: true, genelab: true });
    expect(hubView(run, 'u1').filter(s => s.section === 'ready').map(s => s.control?.customId))
      .toEqual(expect.arrayContaining(actions));
    expect(await run.scheduler.tick(ctx.now())).toBe(3);
    expect(await run.scheduler.tick(ctx.now())).toBe(0);
    expect(dms).toHaveLength(days === 1 ? 3 : 0);
    expect(ctx.db.select().from(schema.alertsSent).all().map(r => r.deliveryState))
      .toEqual(Array(3).fill(days === 1 ? 'delivered' : 'expired'));
    for (const id of actions) await collect(id);
    expect(ctx.db.select().from(schema.dinos).all()).toHaveLength(1);
    expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(2);
    expect(ctx.db.select().from(schema.breedings).get()?.claimedAt).toBe(ctx.now());
    expect(ctx.db.select().from(schema.expeditions).get()?.claimedAt).toBe(ctx.now());
  });

  it.each([['hatchery', 'egg_hatch'], ['expeditions', 'expedition_return'], ['genelab', 'breeding_ready']])(
    'only registers the %s reminder when the other modules are paused', async (module, kind) => {
      const { ctx, due, boot, dms } = fixture();
      ctx.setNow(due);
      const { run } = boot({ [module]: true });
      expect(await run.scheduler.tick(due)).toBe(1);
      expect(ctx.db.select().from(schema.timers).all().filter(t => t.handledAt !== null).map(t => t.kind)).toEqual([kind]);
      expect(dms).toHaveLength(1);
    });
});

describe('scheduler notification handlers', () => {
  it('eggHatchHandler notifies for a live egg and skips a deleted one', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const egg = ctx.db.insert(schema.eggs)
      .values({ userId: 'u1', rarity: 'rare', source: 'shop', obtainedAt: 0, incubationStartedAt: 0, hatchesAt: 0 }).returning().get();
    const { dms, sender } = capture();
    const handler = eggHatchHandler(sender, ctx);
    await handler({ userId: 'u1', refId: egg.id, originGuildId: null });
    expect(dms).toHaveLength(1);
    expect(embedJson(dms[0]).description).toContain('rare egg is ready to hatch');
    // Attach-all-or-nothing: the thumbnail URL and its file ride the same payload.
    // Seeded on the egg's row id, so this is egg #1's face rather than the base.
    // The variant is deterministic — the same id always resolves here.
    expect(embedJson(dms[0]).thumbnail?.url).toBe('attachment://rare-v4.webp');
    expect(fileNames(dms[0])).toContain('rare-v4.webp');
    ctx.db.delete(schema.eggs).run();
    await handler({ userId: 'u1', refId: egg.id, originGuildId: null });
    expect(dms).toHaveLength(1);   // skip-guard: no ping for a consumed egg
  });
  it('eggHatchHandler still notifies as plain text when the rarity has no art on disk', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    // No 'no-such-rarity.webp' ships (or ever will) — this exercises assetImage's
    // null-degrade path the way tests/images.test.ts does at the function level,
    // but here through the handler that actually wires it into a payload.
    const egg = ctx.db.insert(schema.eggs)
      .values({ userId: 'u1', rarity: 'no-such-rarity' as never, source: 'shop', obtainedAt: 0, incubationStartedAt: 0, hatchesAt: 0 }).returning().get();
    const { dms, sender } = capture();
    const handler = eggHatchHandler(sender, ctx);
    await handler({ userId: 'u1', refId: egg.id, originGuildId: null });
    expect(dms).toHaveLength(1);
    expect(embedJson(dms[0]).description).toContain('no-such-rarity egg is ready to hatch');
    expect(embedJson(dms[0]).thumbnail).toBeUndefined();
    expect((dms[0] as { files?: unknown }).files).toBeUndefined();
  });
  it('expeditionReturnHandler notifies unclaimed and skips claimed', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const exp = ctx.db.insert(schema.expeditions)
      .values({ userId: 'u1', siteId: 'coastal_dig', departedAt: 0, returnsAt: 0 }).returning().get();
    const { dms, sender } = capture();
    const handler = expeditionReturnHandler(sender, ctx);
    await handler({ userId: 'u1', refId: exp.id, originGuildId: null });
    expect(dms).toHaveLength(1);
    expect(embedJson(dms[0]).title).toContain('has returned');
    // The banner is seeded on t.userId ('u1' here), but coastal_dig-banner hashes to
    // index 0 for 'u1' and index 0 IS the base file, so this literal is unchanged —
    // see 'the expedition-return notification's banner is seeded on the addressee'
    // below for an assertion that actually moves with the seed.
    expect(embedJson(dms[0]).image?.url).toBe('attachment://coastal_dig-banner.webp');
    expect(fileNames(dms[0])).toContain('coastal_dig-banner.webp');
    ctx.db.update(schema.expeditions).set({ claimedAt: 2 }).run();
    await handler({ userId: 'u1', refId: exp.id, originGuildId: null });
    expect(dms).toHaveLength(1);
  });
  it('handlers never throw, even when delivery fails', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const egg = ctx.db.insert(schema.eggs)
      .values({ userId: 'u1', rarity: 'common', source: 'shop', obtainedAt: 0, incubationStartedAt: 0, hatchesAt: 0 }).returning().get();
    const hostile: Sender = {
      channelSend: async () => { throw new Error('x'); },
      dmSend: async () => { throw new Error('y'); },
    };
    await expect(eggHatchHandler(hostile, ctx)({ userId: 'u1', refId: egg.id, originGuildId: null }))
      .resolves.toBeUndefined();
  });
});

const customIds = (p: NotifyPayload | undefined) =>
  ((p as { components?: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> })?.components ?? [])
    .flatMap((r) => r.toJSON().components.map((c) => c.custom_id));

describe('notification handler buttons', () => {
  it('the egg-ready notification carries a Hatch button pointed at the existing handler', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const egg = ctx.db.insert(schema.eggs)
      .values({ userId: 'u1', rarity: 'rare', source: 'shop', obtainedAt: 0, incubationStartedAt: 0, hatchesAt: 0 }).returning().get();
    const { dms, sender } = capture();
    await eggHatchHandler(sender, ctx)({ userId: 'u1', refId: egg.id, originGuildId: null });
    expect(customIds(dms[0])).toEqual([`hatch:crack:${egg.id}`]);
  });

  it('the breeding-complete notification carries a Claim button', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const b = ctx.db.insert(schema.breedings).values({
      userId: 'u1', parentA: 1, parentB: 2, rarity: 'common', startedAt: 0, readyAt: 0,
    }).returning().get();
    const { dms, sender } = capture();
    await breedingReadyHandler(sender, ctx)({ userId: 'u1', refId: b.id, originGuildId: null });
    expect(customIds(dms[0])).toEqual([`breed:claim:${b.id}`]);
    // ...and the Gene Lab banner, seeded on the player the DM is addressed to. This is the
    // only assertion covering that call site's seed argument: /breed's own screens are
    // pinned separately in tests/genelab-module.test.ts and would not notice this one going.
    expect(fileNames(dms[0])).toContain('gene_lab-v2.webp');
  });

  it('skips return notices addressed to another owner or already claimed at time zero', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const exp = ctx.db.insert(schema.expeditions).values({
      userId: 'u1', siteId: 'coastal_dig', departedAt: 0, returnsAt: 0,
    }).returning().get();
    const { sender, dms } = capture();
    const handle = expeditionReturnHandler(sender, ctx);
    await handle({ userId: 'other', refId: exp.id, originGuildId: null });
    ctx.db.update(schema.expeditions).set({ claimedAt: 0 }).where(eq(schema.expeditions.id, exp.id)).run();
    await handle({ userId: 'u1', refId: exp.id, originGuildId: null });
    expect(dms).toEqual([]);
  });

  it('the expedition-return notification carries a Claim button', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const exp = ctx.db.insert(schema.expeditions).values({
      userId: 'u1', siteId: 'coastal_dig', departedAt: 0, returnsAt: 0,
    }).returning().get();
    const { dms, sender } = capture();
    await expeditionReturnHandler(sender, ctx)({ userId: 'u1', refId: exp.id, originGuildId: null });
    expect(customIds(dms[0])).toEqual([`exp:claim:u1:${exp.id}`]);
  });

  it('the expedition-return notification\'s banner is seeded on the addressee, not fixed to the base face', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u2', lastCollectAt: 0, createdAt: 0 }).run();
    const exp = ctx.db.insert(schema.expeditions).values({
      userId: 'u2', siteId: 'coastal_dig', departedAt: 0, returnsAt: 0,
    }).returning().get();
    const { dms, sender } = capture();
    await expeditionReturnHandler(sender, ctx)({ userId: 'u2', refId: exp.id, originGuildId: null });
    // 'u2' hashes coastal_dig-banner to -v2, unlike 'u1' above — this is the pin that
    // actually goes red if the seed argument at the call site is removed.
    expect(embedJson(dms[0]).image?.url).toBe('attachment://coastal_dig-banner-v2.webp');
    expect(fileNames(dms[0])).toContain('coastal_dig-banner-v2.webp');
  });
});

describe('clientSender', () => {
  it('keeps a final rejection after DM submission uncertain', async () => {
    const client = { users: { createDM: async () => ({ send: async () => {
      throw Object.assign(new Error('late rejection'), { status: 403 });
    } }) } };
    expect(await sendCareDm(clientSender(client as never), 'u1', 'fixture')).toBe('uncertain');
  });

  it('sends to a text channel and rejects non-sendable channels', async () => {
    const sent: unknown[] = [];
    const fakeClient = {
      user: { id: 'bot' },
      channels: { fetch: async () => ({ type: ChannelType.GuildText, guildId: 'g1', permissionsFor: () => ({ has: () => true }), send: async (p: unknown) => { sent.push(p); } }) },
      users: { createDM: async () => ({ send: async (p: unknown) => { sent.push(`dm:${String(p)}`); } }) },
    };
    const s = clientSender(fakeClient as never);
    await s.channelSend('c1', 'hello', 'g1');
    await expect(s.channelSend('c1', 'different server', 'other')).rejects.toThrow('not sendable');
    expect(sent).toEqual(['hello']);
    await s.dmSend('u1', 'direct');
    expect(sent).toEqual(['hello', 'dm:direct']);
    const badClient = { channels: { fetch: async () => ({ isTextBased: () => false }) } };
    await expect(clientSender(badClient as never).channelSend('c1', 'x', 'g1')).rejects.toThrow('not sendable');
  });
  it.each([PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks])('keeps bulletin fields and footer when permission %s is missing', async missing => {
    const sent: NotifyPayload[] = [];
    const client = {
      user: { id: 'bot' },
      channels: { fetch: async () => ({ type: ChannelType.GuildText, guildId: 'g1',
        permissionsFor: () => ({ has: (flag: bigint) => flag !== missing }),
        send: async (p: NotifyPayload) => { sent.push(p); } }) },
    };
    const embed = new EmbedBuilder().setTitle('Cold snap').addFields({ name: 'Today', value: 'Feed cost changes' }).setFooter({ text: 'Tomorrow: Clear skies' });
    await clientSender(client as never).channelSend('c1', {
      embeds: [embed], files: [new AttachmentBuilder(Buffer.from('fixture'), { name: 'art.webp' })],
      nonce: 'daily-news', enforceNonce: true,
    }, 'g1');
    expect(sent).toEqual([{ content: 'Cold snap\nToday\nFeed cost changes\nTomorrow: Clear skies', nonce: 'daily-news', enforceNonce: true, allowedMentions: { parse: [] } }]);
  });
  it('uses the player DM fallback for a historical destination belonging to another server', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.guildSettings).values({ guildId: 'original', notifyChannelId: 'legacy' }).run();
    const sent: string[] = [];
    const client = {
      channels: { fetch: async () => ({ type: ChannelType.GuildText, guildId: 'other', send: async () => { sent.push('channel'); } }) },
      users: { createDM: async (id: string) => ({ send: async () => { sent.push(id); } }) },
    };
    await deliverNotification(clientSender(client as never), ctx, 'player', 'original', 'Ready');
    expect(sent).toEqual(['player']);
  });
  it('passes an object payload straight through to the configured channel and DM channel', async () => {
    const sent: unknown[] = [];
    const fakeClient = {
      user: { id: 'bot' },
      channels: { fetch: async () => ({ type: ChannelType.GuildText, guildId: 'g1', permissionsFor: () => ({ has: () => true }), send: async (p: unknown) => { sent.push(p); } }) },
      users: { createDM: async () => ({ send: async (p: unknown) => { sent.push(p); } }) },
    };
    const s = clientSender(fakeClient as never);
    const embed = new EmbedBuilder().setTitle('t');
    await s.channelSend('c1', { content: '<@u1>', embeds: [embed] }, 'g1');
    await s.dmSend('u1', { embeds: [embed] });
    expect(sent).toEqual([{ content: '<@u1>', embeds: [embed] }, { embeds: [embed] }]);
  });
});
