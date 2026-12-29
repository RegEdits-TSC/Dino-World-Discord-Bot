import { randomUUID } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, escapeMarkdown, MessageFlags, StringSelectMenuBuilder,
  type AttachmentBuilder,
  type ButtonInteraction, type ChatInputCommandInteraction, type StringSelectMenuInteraction } from 'discord.js';
import { privateSource } from '../../core/components.js';
import { assetImage, attach } from '../../core/images.js';
import type { Ctx } from '../../core/context.js';
import { InsufficientFundsError, shortfallLine } from '../../core/economy.js';
import { parkControlKey } from '../park/control-key.js';
import { CareError, escapedRoster, quoteRescue, rescueSelected, type RescueItem } from './service.js';

const PAGE_SIZE = 20;
const LIFETIME = 10 * 60_000;
interface RescueList {
  token: string; park: string; page: number; revision: string; items: RescueItem[]; selected: Set<number>;
  single: boolean; editing?: boolean; expiresAt: number; timer: ReturnType<typeof setTimeout>;
}
const lists = new Map<string, RescueList>();
const money = (n: number) => '$' + n.toLocaleString('en-US');

export function forgetRescueList(userId: string): void {
  const old = lists.get(userId);
  if (old) clearTimeout(old.timer);
  lists.delete(userId);
}

function pageItems(list: RescueList) {
  return list.items.slice(list.page * PAGE_SIZE, (list.page + 1) * PAGE_SIZE);
}

function rescuePayload(item: RescueItem, userId: string, key: string) {
  const embed = new EmbedBuilder().setTitle('🪝 Rescue').setColor(0x3ba55c)
    .setDescription(`Recaptured your ${escapeMarkdown(item.name)} for ${item.fee.toLocaleString('en-US')} cash.`);
  // A named local that is PUSHED onto, never an array assigned wholesale: the next task to
  // add a row to this reply must be able to join it rather than rewrite this expression.
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`care:feed:${userId}:${item.id}:${key}`)
      .setLabel('🍖 Feed it').setStyle(ButtonStyle.Success)));
  const payload: {
    embeds: EmbedBuilder[];
    components: ActionRowBuilder<ButtonBuilder>[];
    files?: AttachmentBuilder[];
  } = { embeds: [embed], components: rows };
  attach(embed, payload, 'image', assetImage('banners', 'rescue'));
  return payload;
}

function render(list: RescueList) {
  const page = pageItems(list);
  const pages = Math.ceil(list.items.length / PAGE_SIZE);
  const id = (action: string) => `rescuelist:${list.token}:${list.revision}:${action}`;
  const total = list.items.reduce((sum, d) => sum + (list.selected.has(d.id) ? d.fee : 0), 0);
  const button = (action: string, label: string, disabled = false, style = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId(id(action)).setLabel(label).setDisabled(disabled).setStyle(style);
  const actions = new ActionRowBuilder<ButtonBuilder>().addComponents(
    button('confirm', 'Confirm rescue', !list.selected.size, ButtonStyle.Primary), button('cancel', 'Cancel'),
  );
  if (list.single) {
    const d = list.items[0];
    return { content: `Rescue **#${d.id} ${escapeMarkdown(d.name)}** for **${money(d.fee)}**?\nThis fee is charged only when you confirm. Expires in 10 minutes.`,
      components: [actions], allowedMentions: { parse: [] } };
  }
  const menu = new StringSelectMenuBuilder().setCustomId(id('pick')).setPlaceholder('Choose dinosaurs on this page')
    .setMinValues(1).setMaxValues(page.length).addOptions(page.map(d => ({
      value: String(d.id), label: `#${d.id} ${d.name} · ${money(d.fee)}`.slice(0, 100), default: list.selected.has(d.id),
    })));
  const controls = new ActionRowBuilder<ButtonBuilder>();
  if (pages > 1) controls.addComponents(button('prev', 'Previous', list.page === 0), button('next', 'Next', list.page + 1 === pages));
  controls.addComponents(
    button('all', `Select all ${list.items.length.toLocaleString('en-US')}`, list.selected.size === list.items.length),
    button('clear', 'Clear page', !page.some(d => list.selected.has(d.id))),
  );
  return { content: `**Rescue dinosaurs** · Page ${list.page + 1} of ${pages}\nSelected across all pages: **${list.selected.size}** · Total: **${money(total)}**`,
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu), controls, actions] };
}

export async function openRescueList(ctx: Ctx, i: ChatInputCommandInteraction, dinoId: number | null = null) {
  const owner = i.user.id;
  const park = parkControlKey(ctx, owner);
  const quote = dinoId === null ? undefined : quoteRescue(ctx, owner, dinoId);
  const items = quote ? [quote.item] : escapedRoster(ctx, owner);
  forgetRescueList(owner);
  if (!park || !items.length) {
    await i.reply({ content: 'All your dinosaurs are accounted for.', flags: MessageFlags.Ephemeral });
    return;
  }
  const token = randomUUID();
  const timer = setTimeout(() => { if (lists.get(owner)?.token === token) forgetRescueList(owner); }, LIFETIME);
  timer.unref();
  const list = { token, park, items, single: dinoId !== null, selected: new Set(dinoId === null ? [] : [dinoId]),
    page: 0, revision: randomUUID(), expiresAt: ctx.now() + LIFETIME, timer };
  lists.set(owner, list);
  const preview = render(list);
  if (quote?.shortfall) preview.content += `\nNot enough cash — that recapture ${shortfallLine(quote.shortfall)}. Collect income before confirming.`;
  await i.reply({ ...preview, flags: MessageFlags.Ephemeral });
}

export async function handleRescueList(ctx: Ctx, i: ButtonInteraction | StringSelectMenuInteraction,
  prepareAction?: (at?: number) => Ctx) {
  const owner = i.user.id;
  const [, token, revision, action] = i.customId.split(':');
  const list = lists.get(owner);
  if (!list || token !== list.token || ctx.now() >= list.expiresAt || parkControlKey(ctx, owner) !== list.park) {
    await i.reply({ content: 'This rescue list expired. Open /rescue again.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (list.single && (!privateSource(i) || !i.isButton() || !['confirm', 'cancel'].includes(action))) {
    await i.reply({ content: 'Use the private confirmation from /rescue.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (list.editing || list.revision !== revision) {
    await i.reply({ content: 'The selection changed. Use the latest list or reopen /rescue.', flags: MessageFlags.Ephemeral });
    return;
  }
  // A list edit is only effective after Discord accepts it. Recheck under
  // the writer lock so progress and its post-dispatch key belong to this park.
  const prepareNavigation = () => {
    if (!prepareAction) return;
    ctx.db.transaction(() => {
      const now = ctx.now();
      if (now < list.expiresAt && parkControlKey(ctx, owner) === list.park) prepareAction(now);
    }, { behavior: 'immediate' });
  };
  // Discord may display an edit and still report a transport failure. Never reuse that view's quote ID.
  const next = { ...list, selected: new Set(list.selected), revision: randomUUID() };
  if (action === 'pick' && i.isStringSelectMenu()) {
    const page = pageItems(list);
    const values = new Set(i.values);
    if ([...values].some(v => !page.some(d => String(d.id) === v))) {
      await i.reply({ content: 'Choose dinosaurs from this page.', flags: MessageFlags.Ephemeral });
      return;
    }
    for (const d of page) {
      if (values.has(String(d.id))) next.selected.add(d.id);
      else next.selected.delete(d.id);
    }
  } else if (action === 'all' && i.isButton() && list.selected.size < list.items.length) {
    for (const d of list.items) next.selected.add(d.id);
  } else if (action === 'clear' && i.isButton() && pageItems(list).some(d => list.selected.has(d.id))) {
    for (const d of pageItems(list)) next.selected.delete(d.id);
  } else if (action === 'next' && list.page + 1 < Math.ceil(list.items.length / PAGE_SIZE)) {
    next.page++;
  } else if (action === 'prev' && list.page > 0) {
    next.page--;
  } else if (action === 'cancel') {
    forgetRescueList(owner);
    try {
      await i.update({ content: 'Rescue cancelled.', components: [] });
    } catch {
      const receipt = { content: 'Rescue cancelled. Open /rescue to start a new list.', flags: MessageFlags.Ephemeral } as const;
      if (i.deferred || i.replied) await i.followUp(receipt);
      else await i.reply(receipt);
    }
    if (!list.single) prepareNavigation();
    return;
  } else if (action === 'confirm' && list.selected.size && i.isButton()) {
    await i.deferUpdate();
    // Another click, a new list, or a park reset may complete during Discord's acknowledgement.
    if (lists.get(owner) !== list || list.editing || list.revision !== revision
        || ctx.now() >= list.expiresAt || parkControlKey(ctx, owner) !== list.park) {
      await i.followUp({ content: 'The rescue list changed. Open /rescue again.', flags: MessageFlags.Ephemeral });
      return;
    }
    const items = list.items.filter(d => list.selected.has(d.id));
    let receipt: ReturnType<typeof rescuePayload> | { content: string; components: [] };
    try {
      const { total, mealKey } = rescueSelected(ctx, owner, list.park, items, list.expiresAt, prepareAction);
      receipt = list.single && mealKey ? rescuePayload(items[0], owner, mealKey)
        : { content: `Rescued **${items.length}** for **${money(total)}**. Check on them with /dino list.`, components: [] };
    } catch (error) {
      if (error instanceof InsufficientFundsError) {
        const advice = list.single ? 'Collect income before confirming.' : 'Choose fewer dinosaurs or collect income.';
        await i.followUp({ content: `This selection ${shortfallLine(error)}. ${advice}`, flags: MessageFlags.Ephemeral });
        return;
      }
      if (!(error instanceof CareError)) throw error;
      receipt = { content: `The rescue did not go through. ${error.message} Open /rescue for a fresh list.`, components: [] };
    }
    forgetRescueList(owner);
    try {
      await i.editReply({ content: '', ...receipt });
    } catch {
      // The database outcome is already known. A failed message edit cannot undo it.
      const content = 'embeds' in receipt ? receipt.embeds[0].data.description : receipt.content;
      await i.followUp({ content, components: receipt.components, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
    return;
  } else {
    await i.deferUpdate();
    return;
  }
  list.editing = true;
  try {
    await i.update(render(next));
    if (lists.get(owner) === list && ctx.now() < list.expiresAt) {
      lists.set(owner, next);
      prepareNavigation();
    }
  } finally {
    list.editing = false;
  }
}
