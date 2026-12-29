import { newerQuestDay } from '../../core/stats.js';
import { individualName } from '../../core/text.js';
import { escapeMarkdown, SlashCommandBuilder, MessageFlags, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { eq } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import type { ModuleManifest } from '../../core/modules.js';
import type { Rarity } from '../../data/types.js';
import { getOrCreateUser } from '../park/service.js';
import { dailyEggOffers, buyEgg, buyFood, foodOrderRejection, lastFoodReceipt, eggPriceAt, foodPriceAt, previewShopEgg, FullIncubatorQuote, todaysDeal, roundCharge, ShopError } from './service.js';
import { deliverEggReceipt, deliverReceipt } from './receipt.js';
import { directEgg, confirmDirectEgg } from './direct-egg.js';
import { EggReceiptError, UsedEggConfirmation } from './purchase.js';
import { eventMods } from '../../core/world.js';
import { eventHeaderLine } from '../world/embeds.js';
import { sellDino, previewSell, sellCashAt, SaleClockBehind, SaleQuoteChanged, ShardError } from './shards.js';
import { locksFor } from '../../core/locks.js';
import { schema } from '../../core/db/index.js';
import { getSpecies } from '../../data/species/index.js';
import { FOOD_BUNDLES, SHOP_EGG_PRICES } from '../../data/shop.js';
import { DECOR } from '../../data/decor.js';
import { InsufficientFundsError, shortfallLine } from '../../core/economy.js';
import { matches, respondRanked, emptyRow, capitalize } from '../../core/autocomplete.js';
import { assetImage, attach } from '../../core/images.js';
import { RARITY_COLOR, incubateRow } from '../hatchery/embeds.js';
import { fullIncubator } from '../hatchery/service.js';
import { RARITY } from '../../data/rarity.js';
import type { AttachmentBuilder } from 'discord.js';
import { emojiTag, rarityEmoji, foodEmoji } from '../../core/emojis.js';
import { FOODS, foodsForDiet, getFood } from '../../data/foods.js';

function saleCard(dinoId: number, userId: string, quote: Omit<ReturnType<typeof previewSell>, 'sellable'>) {
  const { minShards, maxShards, cashValue } = quote;
  const amount = minShards === maxShards ? String(maxShards) : `${minShards}–${maxShards}`;
  const shardText = `${amount} ${maxShards === 1 && minShards === 1 ? 'shard' : 'shards'}`;
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`sell:quoted:${dinoId}:${cashValue}:${minShards}:${maxShards}:${quote.identity}`)
      .setEmoji(emojiTag('dw_cash')).setLabel('Confirm sale').setStyle(ButtonStyle.Danger));
  const embed = new EmbedBuilder().setColor(0xe67e22).setTitle(`${emojiTag('dw_cash')} Confirm sale`)
    .addFields({ name: 'Dinosaur', value: escapeMarkdown(quote.name) })
    .setDescription(`Sell dino #${dinoId} for ${cashValue.toLocaleString('en-US')} cash + ${shardText}${quote.capReached ? ' (daily cap reached)' : ''}?`);
  const payload: { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[]; files?: AttachmentBuilder[] } =
    { embeds: [embed], components: [row] };
  attach(embed, payload, 'image', assetImage('banners', 'sell', userId));
  return payload;
}

const eggRarityChoices = (['common', 'uncommon', 'rare', 'epic', 'legendary'] as const).map((r) => ({ name: r, value: r }));

/**
 * Buy another is private on new receipts. Keep checking the owner because
 * older public receipts still have this button.
 *
 * Unicode in the label, never setEmoji: emojiTag returns '' when no emoji map is loaded and
 * ButtonBuilder#setEmoji throws on that rather than degrading. No price here either — an egg
 * price rolls at every UTC midnight, and only the ephemeral confirm card this opens quotes a
 * number and bakes it into an id.
 */
export function buyAnotherRow(userId: string, rarity: Rarity): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`shop:again:${userId}:${rarity}`)
      .setLabel('🥚 Buy another').setStyle(ButtonStyle.Primary));
}

function orderCard(user: string, rarity: Rarity, price: number, park: string, token: string) {
  const cash = price.toLocaleString('en-US');
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`shop:buy:${user}:${rarity}:${price}:${park}:${token}`)
      .setLabel(`Buy — ${cash} cash`).setStyle(ButtonStyle.Success));
  const start = park.startsWith('n.') ? 'Open your park and buy' : 'Buy';
  return { content: `${start} a **${rarity}** egg for **${cash}** cash? Dismiss to cancel.`,
    components: [row], flags: MessageFlags.Ephemeral as const };
}

function fullEggCard(userId: string, quote: FullIncubatorQuote, token?: string) {
  const price = quote.price.toLocaleString('en-US');
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`shop:waitbuy:${userId}:${quote.rarity}:${quote.price}:${quote.park}:${token ?? 'card'}`)
      .setLabel(`Buy — ${price} cash`).setStyle(ButtonStyle.Primary));
  return {
    content: `All incubator slots are occupied. Eggs already waiting: **${quote.waiting}**.\nBuy a **${quote.rarity}** egg for **${price}** cash to keep in storage? Dismiss this message to cancel.`,
    components: [row], flags: MessageFlags.Ephemeral as const,
  };
}

// Single source of truth for /shop view's header key list: exported so
// tests/world-module.test.ts's per-key anyModRelevant tests exercise this
// exact array, not a duplicated literal that could silently drift from it.
export const SHOP_VIEW_HEADER_KEYS = ['eggPrice', 'foodPrice', 'sellCash'] as const;

// Browsing and autocomplete both show starter offers without opening a park.
function offersFor(ctx: Ctx, userId: string, now: number) {
  const park = ctx.db.select({ best: schema.users.ratingHighWater }).from(schema.users)
    .where(eq(schema.users.discordId, userId)).get();
  return dailyEggOffers(park?.best ?? 0, now);
}

export const shopModule: ModuleManifest = {
  name: 'shop',
  commands: [
    { data: new SlashCommandBuilder().setName('shop').setDescription('Buy eggs, food, and decor')
        .addSubcommand((s) => s.setName('view').setDescription("Today's shop"))
        .addSubcommand((s) => s.setName('egg').setDescription('Buy an egg')
          .addStringOption((o) => o.setName('rarity').setDescription("Egg rarity — today's rotation shows prices").setRequired(true).setAutocomplete(true)))
        .addSubcommand((s) => s.setName('receipt').setDescription('Privately check your latest food purchase'))
        .addSubcommand((s) => s.setName('food').setDescription('Buy food')
          .addStringOption((o) => o.setName('item').setDescription('Food — type to search').setRequired(true).setAutocomplete(true))
          .addIntegerOption((o) => o.setName('units').setDescription('How many').setRequired(true).setMinValue(1))),
      canUpdatePlayer(ctx, i) {
        const sub = i.options.getSubcommand();
        if (sub === 'view' || sub === 'receipt') return false;
        return sub !== 'food' || !foodOrderRejection(ctx, i.user.id, i.createdTimestamp);
      },
      async execute(ctx, i, prepareAction) {
        const sub = i.options.getSubcommand();
        if (sub === 'receipt') {
          await deliverReceipt(i, 'Could not display your receipt. Try `/shop receipt` again.', async () => {
            const receipt = lastFoodReceipt(ctx, i.user.id);
            const content = receipt
              ? `Food receipt #${receipt.id} · <t:${Math.floor(receipt.at / 1000)}:f>\n${receipt.units}× ${receipt.name} · Original charge: ${receipt.total.toLocaleString()} cash.`
              : 'Your park has no recorded food purchases.';
            await i.reply({ content, flags: MessageFlags.Ephemeral });
          });
          return;
        }
        try {
          if (sub === 'view') {
            const now = ctx.now();
            const offers = offersFor(ctx, i.user.id, now);
            const eggLines = offers.length ? offers.map((r) => `• ${rarityEmoji(r)}${r} egg — ${eggPriceAt(r, now).toLocaleString()} cash`).join('\n') : 'No eggs today.';
            const foodLines = (['herbivore', 'carnivore'] as const).map((diet) =>
              foodsForDiet(diet).map((f) => `${foodEmoji(f.id)}${f.name} — ${foodPriceAt(f, now)}/unit, fills ${f.fillTo}`).join('\n'))
              .join('\n');
            const bundleHint = `Buy any amount — e.g. ${FOOD_BUNDLES.join('/')}.`;
            const decorLine = Object.values(DECOR).map((d) => `${d.name} (${d.cost})`).join(' · ');
            // The one global deal (src/modules/shop/service.ts's todaysDeal) —
            // "original" is the event-adjusted price WITHOUT the deal, computed
            // through the same roundCharge primitive eggPriceAt/foodPriceAt use,
            // so this line can never show a number the deal-folded charge disagrees with.
            const deal = todaysDeal(now);
            const dealFood = FOODS[deal.food];
            const dealFoodOriginal = roundCharge(dealFood.unitCost, eventMods(now).foodPrice);
            const dealFoodLine = `${foodEmoji(dealFood.id)}${dealFood.name} — ~~${dealFoodOriginal.toLocaleString()}~~ **${foodPriceAt(dealFood, now).toLocaleString()}** cash/unit`;
            // todaysDeal is computed from the uncommon-ceiling offers (service.ts),
            // not this viewer's own rotation — an epic/legendary-ceiling player's
            // actual `offers` can legitimately exclude it. Showing the egg half
            // unconditionally would sometimes advertise a rarity /shop egg
            // rejects outright, so gate it on the viewer's own offers. Food has
            // no rotation/ceiling gate at all, so its line always shows.
            const dealEggOriginal = roundCharge(SHOP_EGG_PRICES[deal.rarity], eventMods(now).eggPrice);
            const dealEggLine = `${rarityEmoji(deal.rarity)}${capitalize(deal.rarity)} egg — ~~${dealEggOriginal.toLocaleString()}~~ **${eggPriceAt(deal.rarity, now).toLocaleString()}** cash`;
            const dealLine = offers.includes(deal.rarity) ? `${dealEggLine}\n${dealFoodLine}` : dealFoodLine;
            const embed = new EmbedBuilder().setTitle('🏪 Shop — today').setColor(0x5865F2)
              .setDescription(eventHeaderLine(now, SHOP_VIEW_HEADER_KEYS))
              .addFields(
                { name: '🏷️ Daily Deal', value: dealLine },
                { name: '🥚 Eggs (/shop egg)', value: eggLines },
                { name: `${emojiTag('dw_food')} Food Market (/shop food)`, value: `${foodLines}\n${bundleHint}` },
                { name: '🌴 Decor (/decorate)', value: decorLine },
              );
            const payload: { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] } = { embeds: [embed] };
            const order = Object.keys(RARITY);
            const best = offers.length ? offers.reduce((a, b) => (order.indexOf(b) > order.indexOf(a) ? b : a)) : null;
            // No seed: this previews what CAN be bought, so no egg exists yet to key on —
            // there is simply nothing here to seed from. NOT because a viewer seed would
            // make the preview disagree with the egg actually bought: it disagrees either
            // way, since every other egg surface resolves on String(egg.id), so an unseeded
            // preview shows the base while the bought egg usually shows a face.
            attach(embed, payload, 'thumbnail', best ? assetImage('eggs', best) : null);
            // The banner DOES take a seed, unlike the egg preview above it: a banner has no
            // object to key on, so it keys on who is looking and each player gets one stable
            // shopfront. That is the opposite of the preview's problem — a face keyed to the
            // viewer is exactly right for furniture, and exactly wrong for an unbought egg.
            attach(embed, payload, 'image', assetImage('banners', 'shop_food_market', i.user.id));
            await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
          } else if (sub === 'egg') {
            const rarity = i.options.getString('rarity', true) as Rarity;
            const egg = directEgg(ctx, i.user, rarity, i.id, i.createdTimestamp, prepareAction);
            if ('token' in egg) {
              await i.reply(egg.full
                ? fullEggCard(i.user.id, new FullIncubatorQuote(rarity, egg.price, egg.full.waiting, egg.park), egg.token)
                : orderCard(i.user.id, rarity, egg.price, egg.park, egg.token));
              return;
            }
            await deliverReceipt(i, `Purchase recorded for egg #${egg.id}. No additional charge for this order.`, async () => {
              const eggEmbed = new EmbedBuilder().setColor(RARITY_COLOR[egg.rarity] ?? 0x95a5a6)
                .setTitle(`🥚 Bought a ${rarityEmoji(egg.rarity)}${egg.rarity} egg (#${egg.id})`)
                // `/incubate egg:<id>`, never `/incubate <id>`: the option is NAMED
                // (src/modules/hatchery/index.ts, o.setName('egg')), so the old text was not
                // valid Discord syntax. Names only the typed path — the button beside it is
                // gated on the hatchery module being enabled.
                .setDescription(`Incubate it with \`/incubate egg:${egg.id}\`.`);
              // components starts EMPTY and is PUSHED into. Spec §3 gives this surface two
              // controls from two separate tasks; assigning the array wholesale would make
              // whichever lands second silently delete the other's button, with nothing failing.
              const eggPayload: {
                embeds: EmbedBuilder[];
                components: ActionRowBuilder<ButtonBuilder>[];
                files?: AttachmentBuilder[];
              } = { embeds: [eggEmbed], components: [] };
              eggPayload.components.push(buyAnotherRow(i.user.id, egg.rarity));
              // Cross-module mint, and PUSHED, never assigned — same reasoning as the
              // /expedition claim reply: ModuleRegistry routes only enabled modules, so with
              // "hatchery": false this button would answer nothing, and Task 23 (G7-D) owns
              // buyAnotherRow on this same array.
              if (ctx.config.modules.hatchery) eggPayload.components.push(incubateRow(i.user.id, egg.id));
              attach(eggEmbed, eggPayload, 'thumbnail', assetImage('eggs', egg.rarity, String(egg.id)));
              await i.reply({ ...eggPayload, flags: MessageFlags.Ephemeral });
            });
          } else {
            const units = i.options.getInteger('units', true);
            if (!i.id) throw new ShopError('Could not identify this order. Open a fresh food command.');
            const { food, total, receiptId, replay } = buyFood(ctx, i.user.id, i.options.getString('item', true), units,
              { id: i.id, createdAt: i.createdTimestamp }, prepareAction);
            const notice = replay
              ? 'This food order was already processed. You can check your latest purchase with `/shop receipt`.'
              : `Food order #${receiptId} was recorded for ${total.toLocaleString()} cash. Check your park and balance, or open \`/shop receipt\` for your latest purchase.`;
            await deliverReceipt(i, notice, async () => {
              if (replay) {
                await i.reply({ content: notice, flags: MessageFlags.Ephemeral });
                return;
              }
              const foodEmbed = new EmbedBuilder().setColor(0x3ba55c)
                .setTitle(`${emojiTag(food.emoji)} Bought ${units}× ${food.name}`)
                .setDescription(`Paid ${total.toLocaleString()} cash — fills hunger to ${food.fillTo}. Check \`/shop receipt\` or serve it with \`/feed all\`.`);
              const foodPayload: { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] } = { embeds: [foodEmbed] };
              attach(foodEmbed, foodPayload, 'image', assetImage('banners', 'shop_food_market', i.user.id));
              await i.reply({ ...foodPayload, flags: MessageFlags.Ephemeral });
            });
          }
        } catch (e) {
          if (e instanceof FullIncubatorQuote) await i.reply(fullEggCard(i.user.id, e));
          else if (e instanceof ShopError || e instanceof EggReceiptError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          else if (e instanceof InsufficientFundsError) {
            // `sub` is 'egg' or 'food' here — 'view' performs no charge and cannot reach this
            // branch. getFood throws on an unknown id, which buyFood's own ShopError has
            // already caught above by the time this runs.
            const what = sub === 'egg'
              ? `a ${i.options.getString('rarity', true)} egg`
              : `${i.options.getInteger('units', true)}× ${getFood(i.options.getString('item', true)).name}`;
            await i.reply({ content: `Not enough cash — ${what} ${shortfallLine(e)}.`, flags: MessageFlags.Ephemeral });
          }
          else throw e;
        }
      },
      async autocomplete(ctx, i) {
        if (i.options.getSubcommand() === 'food') {
          const inv = ctx.economy.getFoodInventory(i.user.id);
          const q = String(i.options.getFocused());
          const now = ctx.now();
          await respondRanked(i, Object.values(FOODS)
            .filter((f) => matches(q, f.id, f.name, f.diet))
            .map((f) => ({ value: f.id, valid: true,
              // Unicode fallback only — custom tags render literally in autocomplete.
              label: `${f.fallback} ${f.name} — ${foodPriceAt(f, now)} cash/unit, fills ${f.fillTo} (own ${inv[f.id] ?? 0})` })));
          return;
        }
        if (i.options.getSubcommand() !== 'egg') { await i.respond([]); return; }
        const now = ctx.now();
        const offers = offersFor(ctx, i.user.id, now);
        const q = String(i.options.getFocused());
        await respondRanked(i, eggRarityChoices
          .map((c) => c.value as Rarity)
          .filter((r) => matches(q, r))
          .map((r) => ({
            value: r,
            valid: offers.includes(r),
            label: offers.includes(r)
              // 'en-US' pinned: autocomplete labels are asserted verbatim in tests,
              // and the host locale must not change them.
              ? `🥚 ${capitalize(r)} — ${eggPriceAt(r, now).toLocaleString('en-US')} cash`
              : `🥚 ${capitalize(r)} — not in today's shop`,
          })));
      } },
    { data: new SlashCommandBuilder().setName('sell').setDescription('Sell a dino for cash + shards')
        .addIntegerOption((o) => o.setName('dino').setDescription('Dino id from /dino list').setRequired(true).setAutocomplete(true)),
      async execute(ctx, i, prepareAction) {
        const dinoId = i.options.getInteger('dino', true);
        try {
          const p = ctx.db.transaction(() => {
            const now = ctx.now();
            const at = { ...ctx, now: () => now };
            // A clock refusal skips progress setup entirely.
            let preview: ReturnType<typeof previewSell> | ShardError;
            try { preview = previewSell(at, i.user.id, dinoId); }
            catch (e) {
              if (!(e instanceof ShardError) || e instanceof SaleClockBehind) throw e;
              preview = e;
            }
            // A missing ID still opens a first park. Pass the router's progress
            // hook into creation so a failed board or season rolls back starter food too.
            const progress = prepareAction?.(now) ?? at;
            getOrCreateUser({ ...progress, now: at.now }, i.user.id, i.user.displayName);
            return preview;
          }, { behavior: 'immediate' });
          if (p instanceof ShardError) throw p;
          if (!p.sellable) { await i.reply({ content: 'That dino cannot be sold (Mythic or locked).', flags: MessageFlags.Ephemeral }); return; }
          await i.reply({ ...saleCard(dinoId, i.user.id, p), flags: MessageFlags.Ephemeral });
        } catch (e) { if (e instanceof ShardError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral }); else throw e; }
      },
      async autocomplete(ctx, i) {
        const now = ctx.now();
        if (newerQuestDay(ctx, i.user.id, now)) {
          await respondRanked(i, [emptyRow('Sales paused until the park clock catches up', 0)]);
          return;
        }
        const dinos = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, i.user.id)).all();
        if (!dinos.length) { await respondRanked(i, [emptyRow('No dinos — hatch an egg first', 0)]); return; }
        const locks = locksFor({ ...ctx, now: () => now }, i.user.id);
        const q = String(i.options.getFocused());
        await respondRanked(i, dinos
          .map((d) => ({ d, species: getSpecies(d.speciesId) }))
          .filter(({ d, species }) => matches(q, d.id, d.nickname, species.name, species.rarity))
          .map(({ d, species }) => {
            const sellable = species.rarity !== 'mythic' && !locks.dinos.has(d.id);   // mirrors shards.ts
            const name = individualName(d.nickname, species.name);
            const label = !sellable
              ? `🦖 #${d.id} ${name} — ${species.rarity === 'mythic' ? "MYTHIC, can't sell" : 'locked in a trade'}`
              : `🦖 #${d.id} ${name} — ${sellCashAt(species.rarity, now).toLocaleString('en-US')} cash${d.viaTrade ? ', 0 shards (via trade)' : ''}`;
            return { value: d.id, label, valid: sellable };
          }));
      } },
  ],
  components: [
    { prefix: 'sell',
      async execute(ctx, i, prepareAction) {
        const [, action, idStr, ...terms] = i.customId.split(':');
        const dinoId = Number(idStr);
        if (action !== 'quoted' && action !== 'confirm') { await i.deferUpdate(); return; }
        if (!i.message.flags?.has(MessageFlags.Ephemeral)) {
          await i.reply({ content: 'Open /sell for a fresh private confirmation.', flags: MessageFlags.Ephemeral });
          return;
        }
        try {
          // Older cards did not bind the confirmation to the displayed animal.
          if (action === 'confirm' || terms.length === 3) {
            const current = previewSell(ctx, i.user.id, dinoId);
            if (!current.sellable) throw new ShardError('That dino cannot be sold (Mythic or locked).');
            await i.update({ ...saleCard(dinoId, i.user.id, current), content: 'Review the dinosaur and current payout before confirming.', attachments: [] });
            return;
          }
          const identity = terms[3];
          if (terms.length !== 4 || !/^[A-Za-z0-9_-]{22}$/.test(identity)
              || !terms.slice(0, 3).every(term => /^\d+$/.test(term))) { await i.deferUpdate(); return; }
          const [cashValue, minShards, maxShards] = terms.slice(0, 3).map(Number);
          const res = sellDino(ctx, i.user.id, dinoId, { identity, cashValue, minShards, maxShards }, prepareAction);
          const cap = res.capped ? ' (shard cap reached)' : '';
          const content = `${emojiTag('dw_cash')} Sold for **${res.cash.toLocaleString('en-US')}** cash and **${res.shards}** ${res.shards === 1 ? 'shard' : 'shards'}${cap}.`;
          await deliverReceipt(i, content, () => i.update({ content, embeds: [], components: [], attachments: [] }));
        } catch (e) {
          if (e instanceof SaleClockBehind) {
            await i.update({ content: e.message, embeds: [], components: [], attachments: [] });
          } else if (e instanceof SaleQuoteChanged) {
            await i.update({ ...saleCard(dinoId, i.user.id, e.quote), content: e.message, attachments: [] });
          } else if (e instanceof ShardError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          else throw e;
        }
      } },
    { prefix: 'shop', canUpdatePlayer: () => false,
      async execute(ctx, i, prepareAction) {
        const parts = i.customId.split(':');
        const [, action, uid, rarityRaw] = parts;
        // Unknown action first, and it must acknowledge: a bare return paints "This
        // interaction failed" after three seconds, and a stale id from an older deploy lands
        // here. Any future shop action needs its own arm below.
        if (action === 'againyes') {
          await i.reply({ content: 'This older confirmation has expired. Use Buy another for a fresh quote.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (action !== 'again' && action !== 'buy' && action !== 'waitbuy') { await i.deferUpdate(); return; }
        // Older public /shop egg receipts can still be clicked by other players.
        if (i.user.id !== uid) {
          await i.reply({ content: 'That is not your purchase.', flags: MessageFlags.Ephemeral });
          return;
        }
        // Narrow the client-supplied segment against the rarities the builder itself offers,
        // rather than casting it. This is what stops a forged segment being echoed back inside
        // a rendered sentence, and what lets buyEgg below take a real Rarity with no cast.
        const rarity = eggRarityChoices.map((c) => c.value).find((r) => r === rarityRaw);
        if (!rarity) { await i.deferUpdate(); return; }
        if (action === 'again') {
          let terms: ReturnType<typeof previewShopEgg>;
          try { terms = previewShopEgg(ctx, i.user.id, rarity); }
          catch (error) {
            if (!(error instanceof ShopError)) throw error;
            await i.reply({ content: error.message, flags: MessageFlags.Ephemeral });
            return;
          }
          const { price, park, full } = terms;
          if (full) {
            await i.reply(fullEggCard(i.user.id, new FullIncubatorQuote(rarity, price, full.waiting, park)));
            return;
          }
          const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId(`shop:buy:${i.user.id}:${rarity}:${price}:${park}`)
              .setLabel(`Buy — ${price.toLocaleString('en-US')} cash`).setStyle(ButtonStyle.Success));
          await i.reply({
            content: `Buy another **${rarity}** egg for **${price.toLocaleString('en-US')}** cash?`,
            components: [row],
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const quoted = Number(parts[4]);
        const storage = action === 'waitbuy';
        const legacy = action === 'buy' && parts.length === 5;
        const park = parts[5] ?? '';
        // Old storage cards did not identify the slash order. Only newer
        // Buy another previews can use their own message as the payment key.
        const oldStorage = storage && parts.length === 6;
        const token = storage && parts[6] === 'card' ? undefined : parts[6];
        if (parts.length > 7 || (token !== undefined && !/^[A-Za-z0-9_-]{22}$/.test(token)) ||
            (!legacy && (parts.length < 6 || !park)) || !/^\d+$/.test(parts[4]!) || !Number.isSafeInteger(quoted)) {
          await i.deferUpdate(); return;
        }
        if (!i.message.flags?.has(MessageFlags.Ephemeral)) {
          await i.reply({ content: 'This confirmation expired. Open /shop egg for a fresh quote.', flags: MessageFlags.Ephemeral });
          return;
        }
        // Legacy cards may still read a paid receipt. An empty key can never authorize a new purchase.
        try {
          const egg = token
            ? confirmDirectEgg(ctx, i.user, rarity, { token, price: quoted, park, storage }, prepareAction)
            : buyEgg(ctx, i.user.id, rarity, { messageId: i.message.id, price: quoted, park: oldStorage ? '' : park, storage }, prepareAction);
          if ('token' in egg) {
            const { content, components } = fullEggCard(uid, new FullIncubatorQuote(rarity, quoted, egg.full.waiting, park), egg.token);
            await i.update({ content, components });
            return;
          }
          await deliverEggReceipt(i, egg.id, async () => {
            // One named local, pushed into. Cross-module mint: hatch:inc is handled in the
            // HATCHERY module and ModuleRegistry.findComponent searches only ENABLED modules
            // (src/core/modules.ts), so with "hatchery": false this button would answer nothing.
            const rows: ActionRowBuilder<ButtonBuilder>[] = [];
            const showIncubate = ctx.config.modules.hatchery && (!storage || !fullIncubator(ctx, i.user.id));
            if (token && !storage) rows.push(buyAnotherRow(uid, egg.rarity));
            if (showIncubate) rows.push(incubateRow(i.user.id, egg.id));
            await i.update({
              // `/incubate egg:<id>`, never `/incubate <id>`: the option is NAMED
              // (o.setName('egg') in src/modules/hatchery/index.ts). The sentence names only the
              // TYPED path — "below" would be a lie in exactly the configuration the gate above
              // exists for, and nothing would catch it.
              content: storage ? `Bought **${egg.rarity}** egg #${egg.id} for **${quoted.toLocaleString('en-US')}** cash. ${ctx.config.modules.hatchery ? 'Find it in \`/eggs\`.' : 'Your egg is in storage.'}`
                : `🥚 Bought${token ? '' : ' another'} **${egg.rarity}** egg (#${egg.id}) for **${quoted.toLocaleString('en-US')}** cash. Incubate it with \`/incubate egg:${egg.id}\`.`,
              embeds: [], components: rows, attachments: [],
            });
          });
        } catch (e) {
          if (e instanceof UsedEggConfirmation) await deliverEggReceipt(i, e.eggId, () => i.reply({ content: e.message, flags: MessageFlags.Ephemeral }));
          else if (e instanceof FullIncubatorQuote) {
            // This price card is already private. Keep its message ID so a delayed
            // click and the storage confirmation still share one purchase receipt.
            const { content, components } = fullEggCard(i.user.id, e);
            await i.update({ content, components });
          }
          else if (e instanceof ShopError || e instanceof EggReceiptError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          else if (e instanceof InsufficientFundsError) {
            await i.reply({
              content: `Not enough cash — a ${rarity} egg ${shortfallLine(e)}.`,
              flags: MessageFlags.Ephemeral,
            });
          } else throw e;
        }
      } },
  ],
};
