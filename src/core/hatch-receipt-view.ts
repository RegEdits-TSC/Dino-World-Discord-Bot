import { createHash } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction } from 'discord.js';
import { allSpecies } from '../data/species/index.js';
import { clickedIdIsOnMessage } from './components.js';
import type { Ctx } from './context.js';
import { hatchPage, latestHatch } from './hatch-receipts.js';

type Route = 'admin' | 'hatch';

type Receipt = NonNullable<ReturnType<typeof latestHatch>>;

// Restore can reuse an ID within the same park. Bind the button to the
// historical facts too. Authorization still comes from the caller and card.
function receiptKey(r: Receipt) {
  return createHash('sha256').update(JSON.stringify([
    r.userId, r.id, r.eggId, r.dinoId, r.speciesId, r.hatchedAt, r.source, r.viaTrade,
  ])).digest('base64url').slice(0, 22);
}

function control(route: Route, receipt: Receipt, label: 'Hatch receipts' | 'Older' | 'Newer') {
  const action = label === 'Hatch receipts' ? 'open' : 'page';
  return new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Secondary)
    .setCustomId(`${route}:receipts:${receipt.userId}:${receipt.id}:${action}:${receiptKey(receipt)}`);
}

export function hatchReceiptRows(ctx: Ctx, route: Route, userId: string) {
  const latest = latestHatch(ctx, userId);
  return latest ? [new ActionRowBuilder<ButtonBuilder>().addComponents(control(route, latest, 'Hatch receipts'))] : [];
}

export async function hatchReceiptButton(ctx: Ctx, i: ButtonInteraction) {
  const match = /^(admin|hatch):receipts:([a-zA-Z0-9_-]{1,24}):([1-9]\d{0,15}):(open|page):([a-zA-Z0-9_-]{22})$/.exec(i.customId);
  if (!match || !Number.isSafeInteger(Number(match[3])) || !i.message.flags.has(MessageFlags.Ephemeral)
    || !clickedIdIsOnMessage(i) || i.user.id !== (match[1] === 'admin' ? ctx.config.ownerId : match[2])) {
    await i.deferUpdate();
    return;
  }
  const route = match[1] as Route;
  const userId = match[2];
  const page = hatchPage(ctx, userId, Number(match[3]));
  const row = new ActionRowBuilder<ButtonBuilder>();
  let content = 'That hatch receipt is no longer available.';
  if (page && receiptKey(page.receipt) === match[5]) {
    const { receipt, newer, older } = page;
    if (newer) row.addComponents(control(route, newer, 'Newer'));
    if (older) row.addComponents(control(route, older, 'Older'));
    const species = allSpecies().find(s => s.id === receipt.speciesId)?.name ?? 'Unknown species';
    const park = route === 'admin' ? ' · Park ' + userId : '';
    content = `**Hatch receipt${park}** · <t:${Math.floor(receipt.hatchedAt / 1000)}:F>\n`
      + `Egg #${receipt.eggId} → Dinosaur #${receipt.dinoId} · **${species}**\n`
      + `Egg source · ${receipt.source}\n`
      + (receipt.viaTrade ? 'Trade flag present. It can pass down from a parent.' : 'No trade flag at hatch.')
      + '\nThese numbers describe the hatch. Ownership can change afterward.';
  }
  const payload = { content, components: row.components.length ? [row] : [], allowedMentions: { parse: [] } };
  // Keep the private inventory or inspection open. Only navigation replaces a receipt.
  if (match[4] === 'open') await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
  else await i.update(payload);
}
