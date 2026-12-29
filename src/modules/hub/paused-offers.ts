import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } from 'discord.js';
import { and, desc, eq, gt, lt, or } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { InteractionFailure } from '../../core/logger.js';
import type { ComponentDef } from '../../core/modules.js';
import { TRADE_EXPIRY_MS } from '../../data/trade.js';
import { parkControlKey } from '../park/control-key.js';
import { hubRefreshId } from './embeds.js';
import { summarize } from '../trading/summary.js';

const PAGE_SIZE = 3;
const t = schema.trades;

function offerPage(ctx: Ctx, owner: string, key: string, before: number) {
  const offers = ctx.db.select().from(t).where(and(
    eq(t.status, 'pending'), gt(t.createdAt, ctx.now() - TRADE_EXPIRY_MS),
    or(eq(t.fromUser, owner), eq(t.toUser, owner)), before ? lt(t.id, before) : undefined,
  )).orderBy(desc(t.id)).limit(PAGE_SIZE + 1).all();
  const embed = new EmbedBuilder().setTitle('Your paused trade offers').setDescription(offers.length
    ? 'You can close an offer early or leave it open until its original deadline.'
    : before ? 'No older offers are still open.' : 'You have no open offers.');
  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  const button = (action: string, id: number, label: string) => new ButtonBuilder()
    .setCustomId(`hubtrade:${action}:${owner}:${key}:${id}`).setLabel(label).setStyle(ButtonStyle.Secondary);
  const page = offers.slice(0, PAGE_SIZE);
  if (page.length) {
    const actions = new ActionRowBuilder<ButtonBuilder>();
    for (const trade of page) {
      const sent = trade.fromUser === owner;
      const expires = Math.floor((trade.createdAt + TRADE_EXPIRY_MS) / 1000);
      embed.addFields({ name: `Offer #${trade.id}`, value:
        `${sent ? 'To' : 'From'} <@${sent ? trade.toUser : trade.fromUser}> · Expires <t:${expires}:R>\n`
        + `You give: ${summarize(sent ? trade.offer : trade.request)}\nYou get: ${summarize(sent ? trade.request : trade.offer)}` });
      actions.addComponents(button(sent ? 'cancel' : 'decline', trade.id, `${sent ? 'Cancel' : 'Decline'} #${trade.id}`));
    }
    components.push(actions);
  }
  const nav = new ActionRowBuilder<ButtonBuilder>();
  if (offers.length > PAGE_SIZE) nav.addComponents(button('list', page[page.length - 1]!.id, 'Older offers'));
  if (before) nav.addComponents(button('list', 0, 'Newest offers'));
  nav.addComponents(new ButtonBuilder().setCustomId(hubRefreshId(owner, key)).setLabel('Back to Hub').setStyle(ButtonStyle.Secondary));
  components.push(nav);
  return { embeds: [embed], components, allowedMentions: { parse: [] } };
}

export const pausedOffersComponent: ComponentDef = {
  prefix: 'hubtrade',
  canUpdatePlayer: () => false,
  async execute(ctx, i) {
    const [, action, owner, key, rawId, ...extra] = i.customId.split(':');
    const id = Number(rawId);
    if (!i.message.flags.has(MessageFlags.Ephemeral) || !owner || owner !== i.user.id || !key
      || extra.length || !['list', 'cancel', 'decline'].includes(action ?? '')
      || !Number.isSafeInteger(id) || String(id) !== rawId || id < 0 || (action !== 'list' && !id)) {
      await i.reply({ content: 'Open your private /hub to manage your offers.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (ctx.config.modules.trading) {
      await i.reply({ content: 'Trading is open again. Use /trade list for your current offers.', flags: MessageFlags.Ephemeral });
      return;
    }
    // A SQLite writer can outlast the initial Discord response window.
    await i.deferUpdate();
    const result = ctx.db.transaction(() => {
      if (parkControlKey(ctx, owner) !== key) return;
      let content = '';
      let closed = false;
      if (action !== 'list') {
        const now = ctx.now();
        const cancel = action === 'cancel';
        const changed = ctx.db.update(t).set({ status: cancel ? 'cancelled' : 'declined', resolvedAt: now })
          .where(and(eq(t.id, id), eq(cancel ? t.fromUser : t.toUser, owner),
            eq(t.status, 'pending'), gt(t.createdAt, now - TRADE_EXPIRY_MS))).run().changes;
        closed = changed > 0;
        content = closed ? `Offer #${id} ${cancel ? 'cancelled' : 'declined'}.` : 'That offer is no longer available to close.';
      }
      return { closed, payload: { content, ...offerPage(ctx, owner, key, action === 'list' ? id : 0) } };
    }, { behavior: action === 'list' ? 'deferred' : 'immediate' });
    if (!result) {
      await i.followUp({ content: 'That park has changed. Reopen /hub.', flags: MessageFlags.Ephemeral });
      return;
    }
    try { await i.editReply(result.payload); }
    catch (error) { throw new InteractionFailure('trade.paused', result.closed ? 'confirmation' : 'execute', error); }
  },
};
