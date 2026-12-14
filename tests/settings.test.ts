import { describe, it, expect, vi } from 'vitest';
import { ChannelType, MessageFlags, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { makeCtx, fakeCommand, replyText, testRegistry } from './harness.js';
import { routeInteraction } from '../src/core/router.js';
import { settingsModule } from '../src/modules/settings/index.js';
import { schema } from '../src/core/db/index.js';

const cmd = settingsModule.commands[0];

describe('/settings channel', () => {
  it('refuses outside a guild, ephemeral', async () => {
    const ctx = makeCtx();
    const i = fakeCommand({ name: 'settings', sub: 'channel', user: 'u1', options: { channel: 'chan1' } });
    await cmd.execute(ctx, i.asChatInput());
    expect(replyText(i.replies[0])).toContain('Use this in a server');
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    expect(ctx.db.select().from(schema.guildSettings).all()).toHaveLength(0);
  });
  it('inserts then updates the notify channel for a guild', async () => {
    const ctx = makeCtx();
    const first = fakeCommand({ name: 'settings', sub: 'channel', user: 'u1', guild: 'g1', options: { channel: 'chanA' } });
    await cmd.execute(ctx, first.asChatInput());
    expect(replyText(first.replies[0])).toContain('<#chanA>');
    expect(ctx.db.select().from(schema.guildSettings).all()).toEqual([
      { guildId: 'g1', notifyChannelId: 'chanA', worldBroadcast: false, worldNewsAttemptDay: null },
    ]);
    const second = fakeCommand({ name: 'settings', sub: 'channel', user: 'u1', guild: 'g1', options: { channel: 'chanB' } });
    await cmd.execute(ctx, second.asChatInput());
    expect(ctx.db.select().from(schema.guildSettings).all()).toEqual([
      { guildId: 'g1', notifyChannelId: 'chanB', worldBroadcast: false, worldNewsAttemptDay: null },
    ]);
  });
});

describe('/settings world-news', () => {
  it('saves a preference privately and explains a bot-wide pause', async () => {
    const ctx = makeCtx();
    const on = fakeCommand({ name: 'settings', sub: 'world-news', user: 'u1', guild: 'g', options: { state: 'on' } });
    await cmd.execute(ctx, on.asChatInput());
    expect(on.replies[0]).toMatchObject({ content: expect.stringContaining('paused'), flags: MessageFlags.Ephemeral });
    expect(ctx.db.select().from(schema.guildSettings).get()?.worldBroadcast).toBe(true);
  });
  it('refuses outside a guild, ephemeral', async () => {
    const ctx = makeCtx();
    const i = fakeCommand({ name: 'settings', sub: 'world-news', user: 'u1', options: { state: 'on' } });
    await cmd.execute(ctx, i.asChatInput());
    expect(replyText(i.replies[0])).toContain('Use this in a server');
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    expect(ctx.db.select().from(schema.guildSettings).all()).toHaveLength(0);
  });
  it('turns the daily bulletin on without touching a channel that was never set', async () => {
    const ctx = makeCtx();
    ctx.config.modules.world = true;
    const on = fakeCommand({ name: 'settings', sub: 'world-news', user: 'u1', guild: 'g1', options: { state: 'on' } });
    await cmd.execute(ctx, on.asChatInput());
    expect(replyText(on.replies[0])).toContain('bulletin');
    expect(replyText(on.replies[0])).toContain('no notification channel is set yet');
    expect(ctx.db.select().from(schema.guildSettings).all()).toEqual([
      { guildId: 'g1', notifyChannelId: null, worldBroadcast: true, worldNewsAttemptDay: null },
    ]);
  });
  it('toggling world-news does not clobber a previously-set notify channel', async () => {
    const ctx = makeCtx();
    ctx.config.modules.world = true;
    const chan = fakeCommand({ name: 'settings', sub: 'channel', user: 'u1', guild: 'g1', options: { channel: 'chanA' } });
    await cmd.execute(ctx, chan.asChatInput());
    const on = fakeCommand({ name: 'settings', sub: 'world-news', user: 'u1', guild: 'g1', options: { state: 'on' } });
    await cmd.execute(ctx, on.asChatInput());
    expect(replyText(on.replies[0])).toContain('will post in the notification channel');
    expect(ctx.db.select().from(schema.guildSettings).all()).toEqual([
      { guildId: 'g1', notifyChannelId: 'chanA', worldBroadcast: true, worldNewsAttemptDay: null },
    ]);
    const off = fakeCommand({ name: 'settings', sub: 'world-news', user: 'u1', guild: 'g1', options: { state: 'off' } });
    await cmd.execute(ctx, off.asChatInput());
    expect(ctx.db.select().from(schema.guildSettings).all()).toEqual([
      { guildId: 'g1', notifyChannelId: 'chanA', worldBroadcast: false, worldNewsAttemptDay: null },
    ]);
  });
});

describe('Discord-delegated server settings', () => {
  it('keeps Manage Server as the command default and accepts a Discord-delivered guild role override', async () => {
    expect(cmd.data.toJSON().default_member_permissions).toBe(PermissionFlagsBits.ManageGuild.toString());
    const ctx = makeCtx();
    const i = fakeCommand({ name: 'settings', sub: 'world-news', user: 'delegate', guild: 'a', options: { state: 'on' } });
    const interaction = i.asChatInput();
    Object.defineProperty(interaction, 'memberPermissions', { value: new PermissionsBitField() });
    await routeInteraction(ctx, testRegistry, interaction);
    expect(ctx.db.select().from(schema.guildSettings).all()).toEqual([{ guildId: 'a', notifyChannelId: null, worldBroadcast: true, worldNewsAttemptDay: null }]);
  });

  it.each(['world-news', 'channel'])('refuses personal installation authority for %s', async sub => {
    const ctx = makeCtx();
    const options: Record<string, string> = sub === 'channel' ? { channel: 'dest' } : { state: 'on' };
    const i = fakeCommand({ name: 'settings', sub, user: 'delegate', guild: 'a', options });
    const interaction = i.asChatInput();
    Object.defineProperty(interaction, 'authorizingIntegrationOwners', { value: { guildId: null, userId: 'delegate' } });
    await routeInteraction(ctx, testRegistry, interaction);
    expect(i.replies[0]).toMatchObject({ content: expect.stringContaining('server’s installation'), flags: MessageFlags.Ephemeral });
    expect(ctx.db.select().from(schema.guildSettings).all()).toEqual([]);
  });

  it.each(['different guild', 'thread', 'missing view', 'missing send', 'hidden from delegate', 'unavailable'])('preserves the previous channel when the selection is %s', async reason => {
    const ctx = makeCtx();
    ctx.db.insert(schema.guildSettings).values({ guildId: 'a', notifyChannelId: 'old', worldBroadcast: true }).run();
    const i = fakeCommand({ name: 'settings', sub: 'channel', user: 'delegate', guild: 'a', options: { channel: 'new' } });
    const interaction = i.asChatInput();
    const fetch = vi.fn(async () => {
      if (reason === 'unavailable') throw new Error('synthetic lookup failure');
      return { id: 'new', guildId: reason === 'different guild' ? 'b' : 'a',
        type: reason === 'thread' ? ChannelType.PublicThread : ChannelType.GuildText,
        permissionsFor: (who: { id: string }) => new PermissionsBitField(reason === 'hidden from delegate' && who.id === 'delegate' ? [] : reason === 'missing view' && who.id === 'bot' ? ['SendMessages'] :
          reason === 'missing send' ? ['ViewChannel'] : ['ViewChannel', 'SendMessages']) };
    });
    Object.defineProperty(interaction, 'guild', { value: { members: { me: { id: 'bot' } }, channels: { fetch } } });
    await routeInteraction(ctx, testRegistry, interaction);
    expect(fetch).toHaveBeenCalledWith('new', { force: true });
    expect(i.deferOpts).toEqual([{ flags: MessageFlags.Ephemeral }]);
    expect(replyText(i.replies[0])).toContain('previous setting was kept');
    expect(ctx.db.select().from(schema.guildSettings).all()).toEqual([{ guildId: 'a', notifyChannelId: 'old', worldBroadcast: true, worldNewsAttemptDay: null }]);
  });
});
