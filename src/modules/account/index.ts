import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { ModuleManifest } from '../../core/modules.js';
import { beginDeletion, resolveDeletion } from './service.js';

export const accountModule: ModuleManifest = {
  name: 'account',
  commands: [{
    data: new SlashCommandBuilder().setName('account').setDescription('Manage your Dino World account')
      .addSubcommand(s => s.setName('delete').setDescription('Privately review and confirm permanent account deletion')),
    async execute(ctx, i) {
      const token = beginDeletion(ctx, i.user.id);
      if (!token) {
        await i.reply({ content: 'You have no active game data to delete.', flags: MessageFlags.Ephemeral });
        return;
      }
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId('account:cancel:' + token).setLabel('Keep my park').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('account:delete:' + token).setLabel('Permanently delete my account').setStyle(ButtonStyle.Danger),
      );
      await i.reply({ flags: MessageFlags.Ephemeral, components: [row], content: [
        '**Delete your Dino World account across all servers?**',
        'This permanently removes your park, dinosaurs, currency, progress, reminders and leaderboard entries from the active game. Pending trades close and reserved items are released.',
        'Partners keep their own items, amounts and duel results. Your identity and shared deal terms are removed from those game records.',
        'Discord messages already submitted can still arrive. Earlier messages and offline backups are outside this action. You can start a new park later. This confirmation expires in five minutes.',
      ].join('\n\n') });
    },
  }],
  components: [{
    prefix: 'account',
    async execute(ctx, i) {
      await i.deferUpdate();
      const [, action, token, extra] = i.customId.split(':');
      const result = !extra && token && (action === 'delete' || action === 'cancel')
        ? resolveDeletion(ctx, i.user.id, token, action === 'delete', i.createdTimestamp) : 'expired';
      if (result === 'expired') {
        await i.followUp({ content: 'This confirmation is no longer available. Open `/account delete` for a fresh one.', flags: MessageFlags.Ephemeral });
        return;
      }
      const content = result === 'deleted'
        ? 'Your Dino World account has been deleted. You can start fresh whenever you choose.'
        : 'Your park is safe. Deletion was cancelled.';
      await i.editReply({ components: [], content }).catch(async () => {
        await i.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
      });
    },
  }],
};
