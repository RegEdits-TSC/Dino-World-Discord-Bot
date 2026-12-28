import { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ChannelType } from 'discord.js';
import { eq } from 'drizzle-orm';
import type { ModuleManifest } from '../../core/modules.js';
import { schema } from '../../core/db/index.js';

export const settingsModule: ModuleManifest = {
  name: 'settings',
  commands: [
    { data: new SlashCommandBuilder().setName('settings').setDescription('Server settings')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand((s) => s.setName('channel').setDescription('Set the hatch/expedition notification channel')
          .addChannelOption((o) => o.setName('channel').setDescription('Text channel').addChannelTypes(ChannelType.GuildText).setRequired(true)))
        .addSubcommand((s) => s.setName('world-news').setDescription('Post the daily world bulletin in the notification channel')
          .addStringOption((o) => o.setName('state').setDescription('On or off').setRequired(true)
            .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }))),
      canUpdatePlayer: () => false,
      async execute(ctx, i) {
        if (!i.guildId) { await i.reply({ content: 'Use this in a server.', flags: MessageFlags.Ephemeral }); return; }
        // Discord authorizes slash invocations, including Integrations overrides.
        // A personal installation in a server has no authority over that server's settings.
        if (i.authorizingIntegrationOwners?.guildId !== i.guildId && i.commandGuildId !== i.guildId) {
          await i.reply({ content: 'Use this server’s installation of Dino World to change its settings.', flags: MessageFlags.Ephemeral });
          return;
        }
        const sub = i.options.getSubcommand();
        if (sub === 'world-news') {
          const state = i.options.getString('state', true);
          if (state !== 'on' && state !== 'off') {
            await i.reply({ content: 'Choose on or off for world news.', flags: MessageFlags.Ephemeral });
            return;
          }
          const on = state === 'on';
          // Its OWN upsert: the channel branch's onConflictDoUpdate sets only
          // notifyChannelId, and reusing it here would blank the other field.
          ctx.db.insert(schema.guildSettings).values({ guildId: i.guildId, worldBroadcast: on })
            .onConflictDoUpdate({ target: schema.guildSettings.guildId, set: { worldBroadcast: on } }).run();
          // /settings world-news on can legitimately succeed before a notification
          // channel is ever set — worldBroadcastHandler requires BOTH worldBroadcast
          // and a non-null notifyChannelId, so promising a post here would be wrong
          // for a guild that hasn't run /settings channel yet.
          const gs = ctx.db.select().from(schema.guildSettings).where(eq(schema.guildSettings.guildId, i.guildId)).get();
          const onMsg = !ctx.config.modules.world
            ? '🗞️ Preference saved. Daily bulletins are paused for the bot. They can resume when World is enabled and this server has a notification channel.'
            : gs?.notifyChannelId
            ? '🗞️ The daily world bulletin will post in the notification channel.'
            : '🗞️ The daily world bulletin is on, but no notification channel is set yet — run `/settings channel` first, or nothing will post.';
          await i.reply({ content: on ? onMsg : '🗞️ The daily world bulletin is now off.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (sub !== 'channel') {
          await i.reply({ content: 'Choose a current /settings command.', flags: MessageFlags.Ephemeral });
          return;
        }
        const channelId = i.options.getChannel('channel', true).id;
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const guild = i.guild;
        const channel = await guild?.channels.fetch(channelId, { force: true }).catch(() => null);
        const bot = guild?.members.me;
        if (!channel || channel.type !== ChannelType.GuildText || channel.guildId !== i.guildId || !bot
            || !channel.permissionsFor(i.user)?.has(PermissionFlagsBits.ViewChannel)
            || !channel.permissionsFor(bot)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
          await i.editReply('Choose a text channel you can see in this server where Dino World can view and send messages. Your previous setting was kept.');
          return;
        }
        ctx.db.insert(schema.guildSettings).values({ guildId: i.guildId, notifyChannelId: channelId })
          .onConflictDoUpdate({ target: schema.guildSettings.guildId, set: { notifyChannelId: channelId } }).run();
        await i.editReply({ content: `🔔 Notifications will post in <#${channelId}>.` });
      } },
  ],
  components: [],
};
