import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, StringSelectMenuBuilder } from 'discord.js';
import type { ComponentDef, SelectDef } from '../../core/modules.js';
import type { Ctx } from '../../core/context.js';
import { clickedIdIsOnMessage, submittedValuesAreOnMessage } from '../../core/components.js';
import { InsufficientFundsError, shortfallLine } from '../../core/economy.js';
import { DECOR } from '../../data/decor.js';
import { FACILITIES } from '../../data/facilities.js';
import { deliverReceipt } from '../shop/receipt.js';
import { parkControlKey } from './control-key.js';
import { buildLot } from './service.js';
import { replacementOptions, replacementQuote, ReplacementError } from './replacement.js';

export function replacementMenu(ctx: Ctx, owner: string, kind: string, park: string) {
  // The original /build snapshot and these choices must describe the same park.
  const options = ctx.db.transaction(() =>
    parkControlKey(ctx, owner) === park ? replacementOptions(ctx, owner, kind) : null);
  if (options === null) return {
    content: 'Your park changed. Open `/build` again for a fresh replacement menu.',
    flags: MessageFlags.Ephemeral as const,
  };
  if (!options) return;
  if (!options.empty.length) return {
    content: 'All ten lots are full. Use `/dino unassign` to empty a paddock, then open `/build` again.',
    flags: MessageFlags.Ephemeral as const,
  };
  const menu = new StringSelectMenuBuilder().setCustomId(`replace:${owner}:${kind}:${park}:${options.facility.buildCost}`)
    .setPlaceholder('Choose an empty paddock to preview')
    .addOptions(options.empty.map(lot => ({ value: String(lot.id), label: `#${lot.id} ${lot.name} · level ${lot.level}` })));
  return { content: `All ten lots are full. Choose an empty paddock to preview a **${options.facility.name}** for **${options.facility.buildCost.toLocaleString('en-US')} cash**.`,
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)], flags: MessageFlags.Ephemeral as const };
}

function replacementPreview(ctx: Ctx, owner: string, kind: string, lotId: number) {
  const { source, facility, lastOfKind, key } = replacementQuote(ctx, owner, kind, lotId);
  const counts = new Map<string, number>();
  for (const item of source.decor) {
    if (!Object.hasOwn(DECOR, item) && !/^[a-z0-9_]{1,48}$/.test(item)) {
      throw new ReplacementError('This paddock has an unidentified decoration. Choose another paddock or ask the bot owner for help.');
    }
    const name = Object.hasOwn(DECOR, item) ? DECOR[item].name : `Retired (\`${item}\`)`;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const decor = [...counts].map(([name, n]) => `${n}× ${name}`).join(', ');
  if (decor.length > 1_400) throw new ReplacementError('The decoration list is too long to show safely. Choose another paddock or ask the bot owner for help.');
  const price = facility.buildCost.toLocaleString('en-US');
  const button = new ButtonBuilder().setCustomId(`replace:${owner}:${kind}:${source.id}:${key}`)
    .setStyle(ButtonStyle.Danger).setLabel(`Replace for ${price} cash`);
  return {
    flags: MessageFlags.Ephemeral as const,
    content: `Replace empty **${source.name} #${source.id}** (level ${source.level}) with a **level 1 ${facility.name}** for **${price} cash**?\n`
      + `The paddock and its upgrades are permanently removed without a refund. Decorations removed: ${decor || 'none'}.`
      + (lastOfKind ? `\nThis is your last ${source.name}. At ten lots you cannot build another matching paddock for this diet. Dinosaurs in an off-diet paddock earn less and escape sooner.` : ''),
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button)],
  };
}

export const replacementSelect: SelectDef = {
  prefix: 'replace',
  async execute(ctx, i, prepareAction) {
    const [, owner, kind, park, price, extra] = i.customId.split(':');
    if (owner !== i.user.id) { await i.reply({ content: 'Open your own park to replace a paddock.', flags: MessageFlags.Ephemeral }); return; }
    if (extra !== undefined || i.values.length !== 1 || i.component?.disabled
        || !clickedIdIsOnMessage(i) || !submittedValuesAreOnMessage(i)) {
      await i.deferUpdate();
      return;
    }
    try {
      // Only a complete quote can start progress. Release the writer before Discord replies.
      const preview = ctx.db.transaction(() => {
        if (!park || parkControlKey(ctx, owner) !== park || !Object.hasOwn(FACILITIES, kind)
            || price !== String(FACILITIES[kind].buildCost)) {
          throw new ReplacementError('Open `/build` again for a fresh replacement menu and current price.');
        }
        const card = replacementPreview(ctx, owner, kind, Number(i.values[0]));
        prepareAction?.();
        return card;
      }, { behavior: 'immediate' });
      await i.reply(preview);
    } catch (err) {
      if (!(err instanceof ReplacementError)) throw err;
      await i.reply({ content: err.message, flags: MessageFlags.Ephemeral });
    }
  },
};

export const replacementButton: ComponentDef = {
  prefix: 'replace',
  async execute(ctx, i, prepareAction) {
    const [, owner, kind, lot, key] = i.customId.split(':');
    if (owner !== i.user.id) { await i.reply({ content: 'Open your own park to replace a paddock.', flags: MessageFlags.Ephemeral }); return; }
    if (!clickedIdIsOnMessage(i) || !key || !Object.hasOwn(FACILITIES, kind)) { await i.deferUpdate(); return; }
    try {
      const facility = buildLot(ctx, owner, kind, { prepareAction, replacement: { lotId: Number(lot), key } });
      const content = `Replaced paddock #${lot} with **${facility.name}** (lot #${facility.id}) for **${FACILITIES[kind].buildCost.toLocaleString('en-US')} cash**.`;
      await deliverReceipt(i, content, () => i.update({ content, components: [] }));
    } catch (err) {
      if (err instanceof ReplacementError) await i.reply({ content: err.message, flags: MessageFlags.Ephemeral });
      else if (err instanceof InsufficientFundsError) await i.reply({ content: `The ${FACILITIES[kind].name} ${shortfallLine(err)}. Your paddock is still in place.`, flags: MessageFlags.Ephemeral });
      else throw err;
    }
  },
};
