import { confirmDig, orderDig } from './orders.js';
import { deliverReceipt } from '../shop/receipt.js';
import { privateSource } from '../../core/components.js';
import { SlashCommandBuilder, MessageFlags, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import type { AttachmentBuilder } from 'discord.js';
import { eq } from 'drizzle-orm';
import type { ModuleManifest } from '../../core/modules.js';
import type { ExpeditionRewardTerms } from '../../core/db/schema.js';
import { repeatDigKey, rewardQuote, startExpedition, claimFromCommand, claimExpedition, activeExpedition, expeditionFeeFor, ExpeditionError, ExpeditionQuoteRequired } from './service.js';
import { EXPEDITION_SITES } from '../../data/sites.js';
import { InsufficientFundsError, shortfallLine } from '../../core/economy.js';
import { schema } from '../../core/db/index.js';
import { siteUnlocked } from '../park/rating.js';
import { FOODS } from '../../data/foods.js';
import { matches, respondRanked, fmtDuration } from '../../core/autocomplete.js';
import { assetImage, attach } from '../../core/images.js';
import { emojiTag, rarityEmoji } from '../../core/emojis.js';
import { parkControlKey } from '../park/control-key.js';
import { eventMods } from '../../core/world.js';
import { eventHeaderLine } from '../world/embeds.js';
import { hubReceiptNavigation } from '../hub/embeds.js';
import { incubateRow } from '../hatchery/embeds.js';

// '🌋 ' when the site marker resolves, '' when it doesn't — keeps titles clean either way.
function siteMarker(siteId: string): string {
  const t = emojiTag(`dw_site_${siteId}`);
  return t ? `${t} ` : '';
}

export const EXPEDITION_START_HEADER_KEYS = ['expeditionMs', 'expeditionFee', 'expeditionCash', 'expeditionOddsShift'] as const;

const sentNotice = 'Crew dispatched. Check /expedition status for the return time. This order can only be charged once.';

function rewardSummary(terms: ExpeditionRewardTerms): string {
  const rarity = terms.expeditionOddsShift === 0 ? 'standard egg odds'
    : terms.expeditionOddsShift < 0 ? 'eggs one rarity step lower' : 'eggs one rarity step higher';
  return `${terms.expeditionCash}× cash · ${rarity}`;
}

function sitePayload(siteId: string, description: string) {
  const embed = new EmbedBuilder().setColor(0xe8590c)
    .setTitle(`🧭 ${siteMarker(siteId)}${EXPEDITION_SITES[siteId].name}`).setDescription(description);
  const payload: { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] } = { embeds: [embed] };
  attach(embed, payload, 'thumbnail', assetImage('sites', `${siteId}-thumb`));
  return payload;
}

/**
 * The Dig again control, minted onto both surfaces that END an expedition: the
 * /expedition claim reply and the private exp:claim receipt. Older cards can be public, so
 * the owner id rides in the customId and the handler rejects a mismatch before the
 * service call — startExpedition resolves against the CALLER, so a bystander's click would
 * silently dispatch their own crew rather than be refused.
 *
 * Unicode in the LABEL, never setEmoji: emojiTag returns '' when no emoji map is loaded and
 * ButtonBuilder#setEmoji throws on that rather than degrading.
 *
 * No price in this id, deliberately. The fee moves with the world event at every UTC
 * midnight and a public message is durable — the price is quoted, and baked into an id,
 * only on the ephemeral confirm card this button opens (Task 20 (G7-B)).
 */
export function digAgainRow(userId: string, siteId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`exp:again:${userId}:${siteId}`)
      .setLabel('🧭 Dig again').setStyle(ButtonStyle.Primary));
}

export const expeditionsModule: ModuleManifest = {
  name: 'expeditions',
  commands: [
    { data: new SlashCommandBuilder().setName('expedition').setDescription('Send a dig crew out')
        .addSubcommand((s) => s.setName('start').setDescription('Start an expedition')
          .addStringOption((o) => o.setName('site').setDescription('Dig site — locked ones show their star requirement').setRequired(true).setAutocomplete(true)))
        .addSubcommand((s) => s.setName('status').setDescription('Check your active expedition'))
        .addSubcommand((s) => s.setName('claim').setDescription('Claim a returned expedition')),
      async autocomplete(ctx, i) {
        if (i.options.getSubcommand() !== 'start') { await i.respond([]); return; }
        const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, i.user.id)).get();
        const hw = user?.ratingHighWater ?? 0;
        const q = String(i.options.getFocused());
        // Read-only + pure: eventMods has no db access, so calling it here is
        // safe for an autocomplete provider. Without this the picker would
        // quote the site's unmodified cost/duration straight off SiteDef —
        // wrong during, say, an Amber Storm's doubled fee.
        const mods = eventMods(ctx.now());
        const rewards = mods.expeditionCash === 1 && mods.expeditionOddsShift === 0 ? '' : ` · ${rewardSummary(mods)}`;
        await respondRanked(i, Object.values(EXPEDITION_SITES)
          .filter((s) => matches(q, s.id, s.name))
          .map((s) => {
            const unlocked = siteUnlocked(s.unlockRating, hw);
            const fee = expeditionFeeFor(s.cost, mods.expeditionFee);
            const duration = Math.round(s.durationMs * mods.expeditionMs);
            return {
              value: unlocked ? `${s.id}:${fee}:${duration}:${rewardQuote(mods)}` : `${s.id}:locked`, valid: unlocked,
              label: unlocked
                // 'en-US' pinned: labels are asserted verbatim in tests.
                ? `🧭 ${s.name} — ${fee.toLocaleString('en-US')} cash, ${fmtDuration(duration)}${rewards}`
                : `🧭 ${s.name} — LOCKED, needs ★${(s.unlockRating / 100).toFixed(1)}`,
            };
          }));
      },
      async execute(ctx, i, prepareAction) {
        const sub = i.options.getSubcommand();
        const [siteId, ...terms] = sub === 'start' ? i.options.getString('site', true).split(':') : [];
        try {
          if (sub === 'start') {
            if (terms[0] === 'locked') throw new ExpeditionError('That site was locked when selected. Choose an unlocked site to see its terms.');
            if (terms.length && terms.length !== 3) throw new ExpeditionError('Choose a dig site again to see the current terms.');
            const quote = terms.length ? { fee: Number(terms[0]), duration: Number(terms[1]), rewards: terms[2] } : undefined;
            const result = orderDig(ctx, i.user.id, i.guildId, siteId, quote, i.id, i.createdTimestamp, prepareAction);
            if ('customId' in result) {
              const price = result.fee.toLocaleString('en-US');
              const header = eventHeaderLine(result.now, EXPEDITION_START_HEADER_KEYS);
              const action = result.opening ? 'Open your park and send a crew' : 'Send a crew';
              const terms = `${price} cash · ${fmtDuration(result.duration)} · ${rewardSummary(result.rewardTerms)}`;
              const button = new ButtonBuilder().setCustomId(result.customId).setStyle(ButtonStyle.Success)
                .setLabel(`${result.opening ? 'Open park and dig' : 'Dig'} — ${price} cash`);
              await i.reply({ ...sitePayload(siteId, `${header}\n\n${terms}\n\n${action}? No charge until you confirm.`),
                components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button)], flags: MessageFlags.Ephemeral });
              return;
            }
            await deliverReceipt(i, sentNotice, async () => {
              const header = eventHeaderLine(result.departedAt, EXPEDITION_START_HEADER_KEYS);
              await i.reply({ ...sitePayload(result.siteId, `${header}\n\nCrew dispatched — back <t:${Math.floor(result.returnsAt / 1000)}:R>.`), flags: MessageFlags.Ephemeral });
            });
          } else if (sub === 'status') {
            const exp = activeExpedition(ctx, i.user.id);
            if (!exp) { await i.reply({ content: 'No active expedition. Start one with /expedition start.', flags: MessageFlags.Ephemeral }); return; }
            const progress = exp.returnsAt <= ctx.now() ? '✅ Back! Use /expedition claim.'
              : `⏳ Digging — back <t:${Math.floor(exp.returnsAt / 1000)}:R>.`;
            const terms = exp.rewardTerms ? `Departure rewards · ${rewardSummary(exp.rewardTerms)}`
              : 'This earlier trip uses the world event when you collect.';
            await i.reply({ ...sitePayload(exp.siteId, `${progress}\n${terms}`), flags: MessageFlags.Ephemeral });
          } else {
            const { loot, site, egg, rewardTerms, legacy } = claimFromCommand(ctx, i.user.id, i.createdTimestamp, prepareAction);
            const nextStep = ctx.config.modules.hatchery ? `Check /eggs for egg #${egg.id}.` : `Egg #${egg.id} is stored.`;
            const header = `${legacy ? 'Collection' : 'Departure'} rewards · ${rewardSummary(rewardTerms)}`;
            const receipt = `${site.name} claimed — ${loot.eggRarity} egg, ${loot.cash} cash and ${loot.food.qty}× ${FOODS[loot.food.foodId].name}. ${nextStep}\n${header}`;
            await deliverReceipt(i, receipt, async () => {
              const next = ctx.config.modules.hatchery ? `Incubate it with \`/incubate egg:${egg.id}\`.` : 'Stored until the hatchery opens.';
              const embed = new EmbedBuilder().setColor(0xe8590c).setTitle(`🧭 ${siteMarker(site.id)}${site.name} — returned!`)
                .setDescription(`${header}\n\nFound a **${rarityEmoji(loot.eggRarity)}${loot.eggRarity}** egg (#${egg.id})!\n${next}`)
                .addFields(
                  { name: `${emojiTag('dw_cash')} Cash`, value: `+${loot.cash}`, inline: true },
                  { name: `${emojiTag(FOODS[loot.food.foodId].emoji)} ${FOODS[loot.food.foodId].name}`, value: `+${loot.food.qty}`, inline: true });
              // components starts EMPTY and is PUSHED into. Spec §3 gives this surface two
              // controls from two separate tasks; assigning the array wholesale would make
              // whichever lands second silently delete the other's button, with nothing failing.
              const payload: {
                embeds: EmbedBuilder[];
                components: ActionRowBuilder<ButtonBuilder>[];
                files?: AttachmentBuilder[];
              } = { embeds: [embed], components: [] };
              payload.components.push(digAgainRow(i.user.id, site.id));
              // Cross-module mint, and PUSHED, never assigned. hatch:inc is handled in the
              // HATCHERY module, and ModuleRegistry.findComponent searches only enabled modules
              // (src/core/modules.ts), so with "hatchery": false in modules.json this button
              // would be a dead control on the receipt — a click nothing answers at all.
              // Task 19 (G7-A) owns digAgainRow on this same array; assigning it would delete that.
              if (ctx.config.modules.hatchery) payload.components.push(incubateRow(i.user.id, egg.id));
              // i.user.id seeds the banner — the viewer, same rule as every other banner call.
              attach(embed, payload, 'image', assetImage('sites', `${site.id}-banner`, i.user.id));
              attach(embed, payload, 'thumbnail', assetImage('sites', `${site.id}-thumb`));
              await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
            });
          }
        } catch (e) {
          if (e instanceof ExpeditionQuoteRequired) {
            const terms = `${e.fee.toLocaleString('en-US')} cash · ${fmtDuration(e.duration)} · ${rewardSummary(e.rewards)}`;
            const header = eventHeaderLine(e.at, EXPEDITION_START_HEADER_KEYS);
            await i.reply({ ...sitePayload(siteId, `${header}\n\n${terms}. Choose this site from the \`/expedition start\` suggestions to send your crew.`), flags: MessageFlags.Ephemeral });
          } else if (e instanceof ExpeditionError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          else if (e instanceof InsufficientFundsError) {
            const what = EXPEDITION_SITES[siteId]?.name ?? 'that expedition';
            await i.reply({ content: `Not enough cash — ${what} ${shortfallLine(e)}.`, flags: MessageFlags.Ephemeral });
          }
          else throw e;
        }
      } },
  ],
  components: [
    {
      prefix: 'exp',
      async execute(ctx, i, prepareAction) {
        const parts = i.customId.split(':');
        const [, action, uid] = parts;
        // Unknown action FIRST, and it must acknowledge: a bare return paints "This
        // interaction failed" after three seconds, and a stale id from an older deploy lands
        // exactly here. The ordering is pinned by tests/alert-buttons.test.ts's 'exp defers
        // before the owner check on an unknown action, even with a mismatched uid'. Any
        // future exp action needs its own arm below or it lands here silently.
        if (action === 'againyes' || action === 'firstyes') {
          await i.reply({ content: 'This preview expired. Open a new expedition preview to see the departure rewards.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (action !== 'claim' && action !== 'again' && action !== 'go' && action !== 'send' && action !== 'firstsend') {
          await i.deferUpdate();
          return;
        }
        // Every control acts on the player named on the card.
        if (i.user.id !== uid) {
          await i.reply({ content: 'That is not your expedition.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (action === 'claim') {
          const expeditionId = Number(parts[3]);
          if (parts.length !== 4 || !Number.isSafeInteger(expeditionId) || expeditionId <= 0 || String(expeditionId) !== parts[3]) {
            await i.reply({ content: 'Open `/expedition status` to check your current dig, or use `/expedition claim` to collect it.', flags: MessageFlags.Ephemeral });
            return;
          }
          try {
            const { loot, site, egg, rewardTerms, legacy } = claimExpedition(ctx, i.user.id, expeditionId, prepareAction);
            // ONE named local, PUSHED into, never assigned: spec §3 puts two controls on this
            // message and an assignment would silently delete whichever one it did not name.
            const rows: ActionRowBuilder<ButtonBuilder>[] = [];
            rows.push(digAgainRow(i.user.id, site.id));
            // Cross-module mint. hatch:inc is handled in the HATCHERY module and
            // ModuleRegistry.findComponent searches only ENABLED modules (src/core/modules.ts),
            // so with "hatchery": false in modules.json this button would be a dead control on
            // the receipt — a click nothing answers at all.
            if (ctx.config.modules.hatchery) rows.push(incubateRow(i.user.id, egg.id));
            rows.push(...hubReceiptNavigation(i, ctx.config.modules.hub).rows);
            const content = `🧭 **${site.name}** claimed — a **${loot.eggRarity}** egg, **${loot.cash}** cash, and **${loot.food.qty}× ${FOODS[loot.food.foodId].name}**.\n${legacy ? 'Collection' : 'Departure'} rewards · ${rewardSummary(rewardTerms)}`;
            const next = ctx.config.modules.hatchery ? `Check /eggs for egg #${egg.id}.` : `Egg #${egg.id} is stored.`;
            await deliverReceipt(i, `${content}\n${next}`, async () => {
              if (privateSource(i)) {
                await i.update({ content, embeds: [], components: rows, attachments: [] });
              } else {
                // Remove the spent control without publishing the player's receipt.
                await i.update({ components: [] });
                await i.followUp({ content, components: rows, flags: MessageFlags.Ephemeral });
              }
            });
          } catch (e) {
            if (e instanceof ExpeditionError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
            else throw e;
          }
          return;
        }
        const siteId = parts[3];
        // Object.hasOwn, never a truthiness test: EXPEDITION_SITES is a plain object literal
        // (src/data/sites.ts), so EXPEDITION_SITES['constructor'] reads back truthy through
        // Object.prototype with an undefined .cost, and the card would quote "undefined for
        // NaN cash" off a segment the client chose. A truncated id has no fourth segment at
        // all; hasOwn coerces that undefined to the string 'undefined', which is not a site.
        if (!Object.hasOwn(EXPEDITION_SITES, siteId)) { await i.deferUpdate(); return; }
        const site = EXPEDITION_SITES[siteId];
        if (action === 'again') {
          const now = ctx.now();
          const mods = eventMods(now);
          const price = expeditionFeeFor(site.cost, mods.expeditionFee);
          const duration = Math.round(site.durationMs * mods.expeditionMs);
          const firstDig = parts[4] === 'first';
          const key = firstDig ? parkControlKey(ctx, uid) : ctx.db.transaction(() => repeatDigKey(ctx, uid));
          if (!key) {
            await i.reply({ content: 'Open your park before previewing a dig.', flags: MessageFlags.Ephemeral });
            return;
          }
          const confirmId = firstDig ? `exp:firstsend:${uid}:${siteId}:${price}:${rewardQuote(mods)}:${duration}:${key}`
            : `exp:send:${uid}:${siteId}:${price}:${rewardQuote(mods)}:${key}`;
          const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId(confirmId)
              .setLabel(`Dig — ${price.toLocaleString('en-US')} cash`).setStyle(ButtonStyle.Success));
          await i.reply({
            content: `${eventHeaderLine(now, EXPEDITION_START_HEADER_KEYS)}\nDeparture rewards: ${rewardSummary(mods)}.${firstDig ? `\nTrip time: ${fmtDuration(duration)}.` : ''}\n\nSend a crew to **${site.name}** for **${price.toLocaleString('en-US')}** cash?`,
            components: [row],
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const quoted = Number(parts[4]);
        if (action !== 'go' && !Number.isInteger(quoted)) { await i.deferUpdate(); return; }
        try {
          const size = action === 'firstsend' ? 8 : 7;
          if (!i.message.flags?.has(MessageFlags.Ephemeral) || parts.length !== size) {
            throw new ExpeditionError('Open a new expedition preview to check the terms.');
          }
          const quote = { fee: quoted, rewards: parts[5], ...(action === 'firstsend'
            ? { duration: Number(parts[6]), firstParkKey: parts[7] } : { repeatKey: parts[6] }) };
          const exp = action === 'go'
            ? confirmDig(ctx, i.user, i.guildId, i.customId, prepareAction)
            : startExpedition(ctx, i.user.id, siteId, i.guildId, quote, prepareAction);
          await deliverReceipt(i, sentNotice, () => i.update({
            content: `🧭 Crew dispatched to **${site.name}** — back <t:${Math.floor(exp.returnsAt / 1000)}:R>.`,
            embeds: [], components: [], attachments: [],
          }));
        } catch (e) {
          if (e instanceof ExpeditionError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          else if (e instanceof InsufficientFundsError) {
            // A site is a proper place name, so no article — the same clause /expedition
            // start renders (Task 3 (G1-C)), and the numbers come off the error rather than
            // being re-derived here.
            await i.reply({
              content: `Not enough cash — ${site.name} ${shortfallLine(e)}.`,
              flags: MessageFlags.Ephemeral,
            });
          } else throw e;
        }
      },
    },
  ],
};
