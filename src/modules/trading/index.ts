import { SlashCommandBuilder, MessageFlags, EmbedBuilder } from 'discord.js';
import type { AttachmentBuilder } from 'discord.js';
import { eq } from 'drizzle-orm';
import type { ModuleManifest } from '../../core/modules.js';
import type { TradeSide } from '../../core/db/schema.js';
import { schema } from '../../core/db/index.js';
import { getOrCreateUser } from '../park/service.js';
import { createTrade, acceptTrade, declineTrade, cancelTrade, expireStale, listTrades, TradeError } from './service.js';
import { parseIdList } from './validate.js';
import { InsufficientFundsError } from '../../core/economy.js';
import { matches, respondRanked, emptyRow, listCompleter } from '../../core/autocomplete.js';
import { animals, listedFood, setAvailability } from './listings.js';
import { FOODS, type FoodId } from '../../data/foods.js';
import { TRADE_MAX_ITEMS_PER_SIDE } from '../../data/trade.js';
import { paginate, pageRow } from '../../core/paginate.js';
import type { Ctx } from '../../core/context.js';
import { emojiTag, EMOJI_FALLBACK } from '../../core/emojis.js';
import { assetImage, attach } from '../../core/images.js';

// Default formatter is the unicode fallback table, so autocomplete call
// sites (Discord renders custom emoji as literal text there) can call
// summarize(side) unchanged and keep their verbatim-label tests passing.
// Reply/notify call sites pass emojiTag explicitly.
function summarize(side: TradeSide, e: (name: string) => string = (n) => EMOJI_FALLBACK[n] ?? ''): string {
  const parts: string[] = [];
  if (side.dinoIds.length) parts.push(`🦕 dinos ${side.dinoIds.join(',')}`);
  if (side.eggIds.length) parts.push(`🥚 eggs ${side.eggIds.join(',')}`);
  if (side.cash) parts.push(`${e('dw_cash')} ${side.cash}`);
  for (const [id, q] of Object.entries(side.foods)) {
    const f = FOODS[id as FoodId];
    parts.push(`${e(f?.emoji ?? 'dw_food')} ${q} ${f?.name ?? id}`);
  }
  return parts.join(' + ') || 'nothing';
}

function tradeStillExists(ctx: Ctx, id: number): () => boolean {
  return () => !!ctx.db.select({ id: schema.trades.id }).from(schema.trades).where(eq(schema.trades.id, id)).get();
}

function tradeListPayload(ctx: Ctx, userId: string, page: number) {
  const all = listTrades(ctx, userId);
  const { items, page: p, pages } = paginate(all, page);
  const lines = items.length ? items.map((t) => {
    const dir = t.fromUser === userId ? `→ <@${t.toUser}>` : `← <@${t.fromUser}>`;
    return `**#${t.id}** ${dir} — give ${summarize(t.fromUser === userId ? t.offer : t.request, emojiTag)} / get ${summarize(t.fromUser === userId ? t.request : t.offer, emojiTag)}`;
  }).join('\n') : 'No pending trades.';
  const embed = new EmbedBuilder().setTitle('🤝 Pending trades').setDescription(lines).setColor(0x5865F2)
    .setFooter({ text: `Page ${p}/${pages}` });
  const payload: { embeds: EmbedBuilder[]; components: ReturnType<typeof pageRow>[]; files?: AttachmentBuilder[] } =
    { embeds: [embed], components: pages > 1 ? [pageRow('trade', 'list', userId, p, pages)] : [] };
  attach(embed, payload, 'image', assetImage('banners', 'trading'));
  return payload;
}

export const tradingModule: ModuleManifest = {
  name: 'trading',
  commands: [
    { data: new SlashCommandBuilder().setName('trade').setDescription('Trade with another player')
        .addSubcommand((s) => s.setName('offer').setDescription('Offer a trade')
          .addUserOption((o) => o.setName('user').setDescription('Who to trade with').setRequired(true))
          .addStringOption((o) => o.setName('give-dinos').setDescription('Your dinos — type to add, comma-separated').setAutocomplete(true))
          .addStringOption((o) => o.setName('give-eggs').setDescription('Your eggs — type to add, comma-separated').setAutocomplete(true))
          .addIntegerOption((o) => o.setName('give-cash').setDescription('Cash you give').setMinValue(0))
          .addStringOption((o) => o.setName('give-food').setDescription('Food item you give').setAutocomplete(true))
          .addIntegerOption((o) => o.setName('give-food-qty').setDescription('How many of the food item').setMinValue(1))
          .addStringOption((o) => o.setName('want-dinos').setDescription('Their dinos — pick the user first').setAutocomplete(true))
          .addStringOption((o) => o.setName('want-eggs').setDescription('Their eggs — pick the user first').setAutocomplete(true))
          .addIntegerOption((o) => o.setName('want-cash').setDescription('Cash you want').setMinValue(0))
          .addStringOption((o) => o.setName('want-food').setDescription('Food item you want').setAutocomplete(true))
          .addIntegerOption((o) => o.setName('want-food-qty').setDescription('How many of the food item').setMinValue(1)))
        .addSubcommand((s) => s.setName('availability').setDescription('Choose what players across servers can request from your park')
          .addStringOption(o => o.setName('item').setDescription('Search your items and see how much is listed').setRequired(true).setAutocomplete(true))
          .addIntegerOption(o => o.setName('amount').setDescription('Food units to list, or 1 for a dinosaur or egg. Use 0 to withdraw.').setRequired(true).setMinValue(0)))
        .addSubcommand((s) => s.setName('list').setDescription('Your pending trades'))
        .addSubcommand((s) => s.setName('accept').setDescription('Accept a trade')
          .addIntegerOption((o) => o.setName('id').setDescription('Trade — type to search').setRequired(true).setAutocomplete(true)))
        .addSubcommand((s) => s.setName('decline').setDescription('Decline a trade')
          .addIntegerOption((o) => o.setName('id').setDescription('Trade — type to search').setRequired(true).setAutocomplete(true)))
        .addSubcommand((s) => s.setName('cancel').setDescription('Cancel a trade you sent')
          .addIntegerOption((o) => o.setName('id').setDescription('Trade — type to search').setRequired(true).setAutocomplete(true))),
      async execute(ctx, i) {
        getOrCreateUser(ctx, i.user.id, i.user.displayName);
        const sub = i.options.getSubcommand();
        try {
          if (sub === 'availability') {
            const amount = i.options.getInteger('amount', true);
            setAvailability(ctx, i.user.id, i.options.getString('item', true), amount);
            await i.reply({ content: amount
              ? `Listed ${amount} for trade across servers. You choose whether to accept each offer.`
              : 'Withdrawn from new requests. Existing offers keep their original deadline.', flags: MessageFlags.Ephemeral });
            return;
          }
          expireStale(ctx, i.user.id);
          if (sub === 'offer') {
            const target = i.options.getUser('user', true);
            if (target.bot) { await i.reply({ content: 'You cannot trade with a bot.', flags: MessageFlags.Ephemeral }); return; }
            const sideFoods = (item: string | null, qty: number | null): Record<string, number> => {
              if (!item && !qty) return {};
              if (!item || !qty) throw new TradeError('Set both the food item and its qty, or neither.');
              return { [item]: qty };
            };
            const offer: TradeSide = {
              dinoIds: parseIdList(i.options.getString('give-dinos') ?? ''),
              eggIds: parseIdList(i.options.getString('give-eggs') ?? ''),
              cash: i.options.getInteger('give-cash') ?? 0,
              foods: sideFoods(i.options.getString('give-food'), i.options.getInteger('give-food-qty')),
            };
            const request: TradeSide = {
              dinoIds: parseIdList(i.options.getString('want-dinos') ?? ''),
              eggIds: parseIdList(i.options.getString('want-eggs') ?? ''),
              cash: i.options.getInteger('want-cash') ?? 0,
              foods: sideFoods(i.options.getString('want-food'), i.options.getInteger('want-food-qty')),
            };
            const t = createTrade(ctx, i.user.id, target.id, offer, request);
            const offerEmbed = new EmbedBuilder().setColor(0x5865F2)
              .setTitle(`🤝 Trade #${t.id} sent`)
              .setDescription([
                `You give: ${summarize(offer, emojiTag)}`,
                `You want: ${summarize(request, emojiTag)}`,
                `They run \`/trade accept id:${t.id}\`.`,
              ].join('\n'));
            // The ping goes in `content` AND in allowedMentions: the client-wide
            // `allowedMentions: { parse: [] }` (src/index.ts) means a bare <@id> in
            // content notifies nobody. A per-message value replaces that default, so
            // whitelisting just the recipient pings them and nothing else.
            const offerPayload: { content: string; embeds: EmbedBuilder[]; files?: AttachmentBuilder[]; allowedMentions: { users: string[] } } =
              { content: `<@${target.id}>`, embeds: [offerEmbed], allowedMentions: { users: [target.id] } };
            attach(offerEmbed, offerPayload, 'image', assetImage('banners', 'trading'));
            await i.reply(offerPayload);
            // originGuildId is the acting user's guild, so delivery falls back to DM when the counterparty isn't in that guild's notify channel.
            await ctx.notify(target.id, i.guildId,
              `📨 Trade #${t.id} from **${i.user.displayName}** — they give ${summarize(offer, emojiTag)}, they want ${summarize(request, emojiTag)}. Run \`/trade accept id:${t.id}\`.`, tradeStillExists(ctx, t.id));
          } else if (sub === 'list') {
            await i.reply(tradeListPayload(ctx, i.user.id, 1));
          } else if (sub === 'accept') {
            const t = acceptTrade(ctx, i.user.id, i.options.getInteger('id', true));
            const acceptEmbed = new EmbedBuilder().setColor(0x2ecc71)
              .setTitle(`✅ Trade #${t.id} completed!`)
              .setDescription('Everything has changed hands — check `/dino list`, `/eggs`, or `/park view`.');
            const acceptPayload: { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] } = { embeds: [acceptEmbed] };
            attach(acceptEmbed, acceptPayload, 'image', assetImage('banners', 'trading'));
            await i.reply(acceptPayload);
            await ctx.notify(t.fromUser, i.guildId, `✅ **${i.user.displayName}** accepted your trade #${t.id}!`, tradeStillExists(ctx, t.id));
          } else if (sub === 'decline') {
            const declineId = i.options.getInteger('id', true);
            const declined = ctx.db.select().from(schema.trades).where(eq(schema.trades.id, declineId)).get();
            declineTrade(ctx, i.user.id, declineId);
            await i.reply({ content: '❌ Trade declined.' });
            if (declined) await ctx.notify(declined.fromUser, i.guildId, `❌ Your trade #${declined.id} was declined.`, tradeStillExists(ctx, declined.id));
          } else {
            cancelTrade(ctx, i.user.id, i.options.getInteger('id', true));
            await i.reply({ content: '🚫 Trade cancelled.' });
          }
        } catch (e) {
          if (e instanceof TradeError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          else if (e instanceof InsufficientFundsError) {
            // Backstop only: acceptTrade runs verifySide over BOTH sides before its
            // transaction, and verifySide already refuses a side that cannot cover its own
            // cash and food with a TradeError. Each side's net is bounded below by what it
            // gives, which verifySide proved it holds, so neither apply can overdraw.
            //
            // shortfallLine is deliberately NOT used here — the one place in this sweep that
            // skips it. acceptTrade applies to trade.fromUser first, so if this ever did fire
            // the numbers could describe the SENDER's wallet while the reply is shown to the
            // recipient, and shortfallLine says "you have", which would then be a false
            // statement about the reader's own balance. The gap is quoted without claiming
            // whose it is.
            const what = e.foodId ? FOODS[e.foodId].name : e.wallet;
            const short = (e.needed - e.held).toLocaleString('en-US');
            await i.reply({
              content: `Not enough ${what} for that trade — one side is ${short} short.`,
              flags: MessageFlags.Ephemeral,
            });
          }
          else throw e;
        }
      },
      async autocomplete(ctx, i) {
        if (i.options.getSubcommand() === 'availability') {
          const q = String(i.options.getFocused(true).value);
          const entries = (['dino', 'egg'] as const).flatMap(kind => animals(ctx, i.user.id, kind, 'manage').map(a => ({
            value: `${kind}:${a.id}`, valid: true,
            label: `${a.label} #${a.id} — ${a.listed ? 'listed' : 'private'}${a.eligible ? '' : ' (currently unavailable)'}`,
          })));
          const listed = listedFood(ctx, i.user.id);
          const stock = ctx.economy.getFoodInventory(i.user.id);
          for (const f of Object.values(FOODS)) {
            if (stock[f.id]) entries.push({ value: `food:${f.id}`, valid: true, label: `${f.name} — ${listed[f.id] ?? 0} listed of ${stock[f.id]} held` });
          }
          await respondRanked(i, entries.filter(e => matches(q, e.value, e.label)));
          return;
        }
        const sub = i.options.getSubcommand();
        if (sub === 'accept' || sub === 'decline' || sub === 'cancel') {
          expireStale(ctx, i.user.id);
          const q = String(i.options.getFocused());
          const trades = listTrades(ctx, i.user.id).filter((t) => matches(q, t.id));
          if (!trades.length) { await respondRanked(i, [emptyRow('No pending trades', 0)]); return; }
          const wantIncoming = sub !== 'cancel';
          await respondRanked(i, trades.map((t) => {
            const incoming = t.toUser === i.user.id;
            const other = incoming ? t.fromUser : t.toUser;
            const otherName = ctx.db.select().from(schema.users)
              .where(eq(schema.users.discordId, other)).get()?.displayName ?? other;
            const mineGive = t.fromUser === i.user.id ? t.offer : t.request;
            const mineGet = t.fromUser === i.user.id ? t.request : t.offer;
            const base = `🤝 #${t.id} ${incoming ? '←' : '→'} ${otherName} — give ${summarize(mineGive)} / get ${summarize(mineGet)}`;
            const valid = incoming === wantIncoming;
            return {
              value: t.id, valid,
              label: valid ? base : `${base} — ${incoming ? 'incoming, use /trade accept' : 'your outgoing, use /trade cancel'}`,
            };
          }));
          return;
        }
        if (sub === 'offer') {
          const focused = i.options.getFocused(true);
          if (focused.name === 'give-food' || focused.name === 'want-food') {
            let ownerId = i.user.id;
            if (focused.name === 'want-food') {
              const target = i.options.get('user')?.value;
              if (typeof target !== 'string') { await i.respond([{ name: 'Pick the user option first', value: '-' }]); return; }
              ownerId = target;
            }
            if (focused.name === 'want-food') {
              const stock = listedFood(ctx, ownerId);
              await respondRanked(i, Object.values(FOODS)
                .filter(f => stock[f.id] && matches(String(focused.value), f.id, f.name, f.diet))
                .map(f => ({ value: f.id, valid: true, label: `${f.fallback} ${f.name} — ${stock[f.id]} available` })));
              return;
            }
            const inv = ctx.economy.getFoodInventory(ownerId);
            const q = String(focused.value);
            await respondRanked(i, Object.values(FOODS)
              .filter((f) => matches(q, f.id, f.name, f.diet))
              .map((f) => ({ value: f.id, valid: (inv[f.id] ?? 0) > 0,
                label: `${f.fallback} ${f.name} — you hold ${inv[f.id] ?? 0}` })));
            return;
          }
          const isWant = focused.name.startsWith('want-');
          const isDino = focused.name.endsWith('-dinos');
          if (!focused.name.endsWith('-dinos') && !focused.name.endsWith('-eggs')) { await i.respond([]); return; }
          let ownerId = i.user.id;
          if (isWant) {
            const target = i.options.get('user')?.value;
            if (typeof target !== 'string') { await i.respond([{ name: 'Pick the user option first', value: '-' }]); return; }
            ownerId = target;
          }
          const candidates = animals(ctx, ownerId, isDino ? 'dino' : 'egg', isWant ? 'want' : 'give');
          const rows = listCompleter(String(focused.value), candidates, { maxItems: TRADE_MAX_ITEMS_PER_SIDE });
          await i.respond(rows.length ? rows
            : [{ name: candidates.length ? 'No more matches' : (isWant ? 'No items listed for trade' : 'You have no tradeable items'), value: '-' }]);
          return;
        }
        await i.respond([]);
      } },
  ],
  components: [
    { prefix: 'trade', async execute(ctx, i) {
        const [, action, uid, pageStr] = i.customId.split(':');
        if (action !== 'list') return;
        if (i.user.id !== uid) { await i.reply({ content: 'Not your list.', flags: MessageFlags.Ephemeral }); return; }
        expireStale(ctx, i.user.id);
        await i.update({ ...tradeListPayload(ctx, i.user.id, Number(pageStr)), attachments: [] });
      } },
  ],
};
