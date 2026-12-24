import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import type { ModuleManifest } from '../../core/modules.js';
import { getOrCreateUser } from '../park/service.js';
import { deliverReceipt } from '../shop/receipt.js';
import { recomputeRating } from '../park/rating.js';
import { InsufficientFundsError, shortfallLine } from '../../core/economy.js';
import { ATTRACTIONS } from '../../data/attractions.js';
import { guestsPayload, attractionPrompt, builtPayload, milestonePayload } from './embeds.js';
import {
  quoteAttraction, confirmAttraction, claimMilestone, AttractionQuoteError,
  UnknownAttractionError, AttractionLockedError,
  AttractionMaxedError, MilestoneUnavailableError,
} from './service.js';

function purchaseError(e: unknown, kind: string): string {
  if (e instanceof AttractionQuoteError) return e.message;
  if (e instanceof AttractionLockedError) return `Your park is not drawing enough guests for the ${e.message} yet.`;
  if (e instanceof AttractionMaxedError) return `Your ${e.message} is already at its top level.`;
  if (e instanceof UnknownAttractionError) return 'No such attraction.';
  if (e instanceof InsufficientFundsError) return `Not enough cash — the ${ATTRACTIONS[kind].name} ${shortfallLine(e)}.`;
  throw e;
}

const attractionChoices = Object.values(ATTRACTIONS).map((d) => ({ name: d.name, value: d.kind }));

export const guestsModule: ModuleManifest = {
  name: 'guests',
  commands: [
    {
      data: new SlashCommandBuilder().setName('guests').setDescription('Park attendance and attractions')
        .addSubcommand((s) => s.setName('view').setDescription('Your attendance, attractions and milestones'))
        .addSubcommand((s) => s.setName('build').setDescription('Build or upgrade an attraction')
          .addStringOption((o) => o.setName('attraction').setDescription('Which attraction')
            .setRequired(true).addChoices(...attractionChoices)))
        .addSubcommand((s) => s.setName('claim').setDescription('Claim a reached attendance milestone')),
      canUpdatePlayer: (_ctx, i) => i.options.getSubcommand() !== 'build',
      async execute(ctx, i) {
        if (i.options.getSubcommand() !== 'build') getOrCreateUser(ctx, i.user.id, i.user.displayName);
        // A real switch with a default arm, never a fallthrough to the view: the /park
        // dispatch trap (a new subcommand silently rendering the dashboard and reporting
        // success for a command that did nothing) is what this shape exists to avoid.
        switch (i.options.getSubcommand()) {
          // Views must leave recorded scores and historical unlocks untouched.
          // Trading checks current comfort independently of visits to this screen.
          case 'view':
            await i.reply({ ...guestsPayload(ctx, i.user.id), flags: MessageFlags.Ephemeral });
            return;
          case 'build': {
            const kind = i.options.getString('attraction', true);
            let quote;
            try { quote = ctx.db.transaction(() => quoteAttraction(ctx, i.user.id, kind)); }
            catch (e) {
              await i.reply({ content: purchaseError(e, kind), flags: MessageFlags.Ephemeral });
              return;
            }
            await i.reply({ ...attractionPrompt(quote), flags: MessageFlags.Ephemeral });
            return;
          }
          case 'claim':
            // Same reason as build: claimableMilestones gates on the stored high-water, so a
            // pre-migration account would be offered nothing until some other command
            // stamped it. This arm leads straight to a payout, so the write belongs here.
            recomputeRating(ctx, i.user.id);
            await i.reply({ ...milestonePayload(ctx, i.user.id), flags: MessageFlags.Ephemeral });
            return;
          default:
            await i.reply({ content: 'Unknown /guests subcommand.', flags: MessageFlags.Ephemeral });
        }
      },
    },
  ],
  components: [
    {
      prefix: 'guests',
      // Only a validated claim or purchase may prepare a player's progress.
      canUpdatePlayer: () => false,
      async execute(ctx, i, prepareAction) {
        const [, action, uid, kind] = i.customId.split(':');
        if (action !== 'reward' && action !== 'claim' && action !== 'buy') { await i.deferUpdate(); return; }
        if (i.user.id !== uid) {
          await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (action === 'buy') {
          if (!i.message.flags?.has(MessageFlags.Ephemeral)) {
            await i.reply({ content: 'Open /guests build for a fresh confirmation.', flags: MessageFlags.Ephemeral });
            return;
          }
          let purchase;
          try { purchase = confirmAttraction(ctx, uid, kind, i.customId, prepareAction); }
          catch (e) {
            await i.reply({ content: purchaseError(e, kind), flags: MessageFlags.Ephemeral });
            return;
          }
          const { def, level, cost } = purchase;
          const paid = `Paid **${cost.toLocaleString('en-US')} cash**.`;
          await deliverReceipt(i, `${def.name} reached level ${level}. ${paid}`,
            () => i.update({ ...builtPayload(ctx, uid, def, level), components: [], content: paid }));
          return;
        }
        let milestone;
        try {
          milestone = claimMilestone(ctx, uid, i.customId, prepareAction);
        } catch (e) {
          if (!(e instanceof MilestoneUnavailableError)) throw e;
          await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          return;
        }
        await deliverReceipt(i, `Claimed **${milestone.name}**. Reopen /guests claim for remaining rewards.`,
          () => {
            // An edit inherits its source audience. Older channel cards need a separate private reply.
            const dashboard = guestsPayload(ctx, uid);
            return i.message.flags?.has(MessageFlags.Ephemeral)
              ? i.update(dashboard)
              : i.reply({ ...dashboard, flags: MessageFlags.Ephemeral });
          });
      },
    },
  ],
};
