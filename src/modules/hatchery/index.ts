import { hatchReceiptButton, hatchReceiptRows } from '../../core/hatch-receipt-view.js';
import { privateSource } from '../../core/components.js';
import { SlashCommandBuilder, MessageFlags, ActionRow, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, type AttachmentBuilder, type MessageActionRowComponent, type APIActionRowComponent, type APIButtonComponent } from 'discord.js';
import { eq, and } from 'drizzle-orm';
import type { CommandDef, ModuleManifest } from '../../core/modules.js';
import { schema } from '../../core/db/index.js';
import { hatchControlKey, parkControlKey } from '../park/control-key.js';
import { getOrCreateUser } from '../park/service.js';
import { incubateEgg, hatchEgg, HatcheryError } from './service.js';
import { MYTHIC_SHARD_COST } from '../../data/sell.js';
import { deliverEggReceipt, deliverReceipt } from '../shop/receipt.js';
import { EggReceiptError, UsedEggConfirmation } from '../shop/purchase.js';
import { buyMythicEgg, mythicSpeciesChoices, ShardError } from '../shop/shards.js';
import { locksFor } from '../../core/locks.js';
import { getSpecies } from '../../data/species/index.js';
import { preHatchPayload, revealPayload, eggListPayload, RARITY_COLOR, incubateRow } from './embeds.js';
import { assetImage, attach } from '../../core/images.js';
import { rarityEmoji } from '../../core/emojis.js';
import { traitLines } from '../../core/trait-display.js';
import { InsufficientFundsError, shortfallLine } from '../../core/economy.js';
import { matches, respondRanked, emptyRow, eggLabel } from '../../core/autocomplete.js';
import { hubReceiptNavigation } from '../hub/embeds.js';
import { assignRow } from '../park/embeds.js';

const mythicChoices = mythicSpeciesChoices().map((s) => ({ name: s.name, value: s.id }));

// Discord cannot serialize more than 25 fixed choices. Keep the short picker
// for today's catalog and switch to a searchable one before crossing the limit.
export function mythicCommand(choices: typeof mythicChoices): CommandDef {
  const searchable = choices.length > 25;
  const eligible = new Map(choices.map(choice => [choice.value, choice]));
  return {
    data: new SlashCommandBuilder().setName('mythic').setDescription('Spend 500 shards on a Mythic egg (needs 8★)')
      .addStringOption(o => {
        o.setName('species').setDescription('Which Mythic').setRequired(true);
        return searchable ? o.setAutocomplete(true) : o.addChoices(...choices);
      }),
    autocomplete: searchable ? async (_ctx, i) => {
      const query = String(i.options.getFocused()).trim().toLowerCase();
      const found = choices.filter(c => matches(query, c.value, c.name));
      // An exact ID must stay reachable even when it is part of 25 other names.
      const exact = found.find(c => c.value.toLowerCase() === query)
        ?? found.find(c => c.name.toLowerCase() === query);
      await respondRanked(i, found.map(c => ({ value: c.value, label: c.name, valid: c === exact })));
    } : undefined,
    canUpdatePlayer: (_ctx, i) => eligible.has(i.options.getString('species', true)),
    async execute(ctx, i) {
      const speciesId = i.options.getString('species', true);
      const species = eligible.get(speciesId);
      if (!species) {
        await i.reply({ content: 'Choose a Mythic species from /mythic.', flags: MessageFlags.Ephemeral });
        return;
      }
      const park = ctx.db.transaction(() => {
        getOrCreateUser(ctx, i.user.id, i.user.displayName);
        return parkControlKey(ctx, i.user.id)!;
      }, { behavior: 'immediate' });
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`mythic:buy:${i.user.id}:${speciesId}:${MYTHIC_SHARD_COST}:${park}`).setLabel(`🌟 Confirm — ${MYTHIC_SHARD_COST} shards`).setStyle(ButtonStyle.Danger),
      );
      await i.reply({ content: `Spend **${MYTHIC_SHARD_COST} shards** on a Mythic **${species.name}** egg?`, components: [row], flags: MessageFlags.Ephemeral });
    },
  };
}

export const hatcheryModule: ModuleManifest = {
  name: 'hatchery',
  commands: [
    { data: new SlashCommandBuilder().setName('eggs').setDescription('Your eggs and incubator'),
      async execute(ctx, i) {
        getOrCreateUser(ctx, i.user.id, i.user.displayName);
        const eggs = ctx.db.select().from(schema.eggs).where(eq(schema.eggs.userId, i.user.id)).all();
        const payload = eggListPayload(eggs, ctx.now(), i.user.id, 1, locksFor(ctx, i.user.id).eggs);
        payload.components.push(...hatchReceiptRows(ctx, 'hatch', i.user.id));
        await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
      } },
    { data: new SlashCommandBuilder().setName('incubate').setDescription('Start incubating an egg')
        .addIntegerOption((o) => o.setName('egg').setDescription('Egg — type to search').setRequired(true).setAutocomplete(true)),
      async execute(ctx, i) {
        getOrCreateUser(ctx, i.user.id, i.user.displayName);
        try {
          const egg = incubateEgg(ctx, i.user.id, i.options.getInteger('egg', true), i.guildId);
          const embed = new EmbedBuilder().setColor(RARITY_COLOR[egg.rarity] ?? 0x95a5a6)
            .setTitle(`🥚 Incubating your ${rarityEmoji(egg.rarity)}${egg.rarity} egg`)
            .setDescription(`Ready <t:${Math.floor(egg.hatchesAt! / 1000)}:R> — then run \`/hatch egg:${egg.id}\`.`);
          const payload: { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] } = { embeds: [embed] };
          attach(embed, payload, 'thumbnail', assetImage('eggs', egg.rarity, String(egg.id)));
          await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
        } catch (e) { if (e instanceof HatcheryError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral }); else throw e; }
      },
      async autocomplete(ctx, i) {
        const eggs = ctx.db.select().from(schema.eggs).where(eq(schema.eggs.userId, i.user.id)).all();
        if (!eggs.length) { await respondRanked(i, [emptyRow('No eggs — get one from /shop egg or /expedition', 0)]); return; }
        const locks = locksFor(ctx, i.user.id);   // one batched read, not one per row
        const q = String(i.options.getFocused());
        await respondRanked(i, eggs
          .filter((e) => matches(q, e.id, e.rarity))
          .map((e) => ({ value: e.id, label: eggLabel(e, ctx.now(), locks.eggs.has(e.id)),
            valid: e.incubationStartedAt === null && !locks.eggs.has(e.id) })));
      } },
    { data: new SlashCommandBuilder().setName('hatch').setDescription('Hatch a ready egg')
        .addIntegerOption((o) => o.setName('egg').setDescription('Egg — type to search').setRequired(true).setAutocomplete(true)),
      async execute(ctx, i) {
        getOrCreateUser(ctx, i.user.id, i.user.displayName);
        const eggId = i.options.getInteger('egg', true);
        const egg = ctx.db.select().from(schema.eggs).where(and(eq(schema.eggs.id, eggId), eq(schema.eggs.userId, i.user.id))).get();
        if (!egg) { await i.reply({ content: 'You do not own that egg.', flags: MessageFlags.Ephemeral }); return; }
        if (locksFor(ctx, i.user.id).eggs.has(eggId)) { await i.reply({ content: 'That egg is locked in a pending trade.', flags: MessageFlags.Ephemeral }); return; }
        if (egg.hatchesAt === null || egg.hatchesAt > ctx.now()) { await i.reply({ content: 'That egg is not ready to hatch.', flags: MessageFlags.Ephemeral }); return; }
        await i.reply(preHatchPayload(egg.rarity, eggId, ctx.now()));
      },
      async autocomplete(ctx, i) {
        const eggs = ctx.db.select().from(schema.eggs).where(eq(schema.eggs.userId, i.user.id)).all();
        if (!eggs.length) { await respondRanked(i, [emptyRow('No eggs — get one from /shop egg or /expedition', 0)]); return; }
        const locks = locksFor(ctx, i.user.id);   // one batched read, not one per row
        const q = String(i.options.getFocused());
        await respondRanked(i, eggs
          .filter((e) => matches(q, e.id, e.rarity))
          .map((e) => ({ value: e.id, label: eggLabel(e, ctx.now(), locks.eggs.has(e.id)),
            valid: e.hatchesAt !== null && e.hatchesAt <= ctx.now() && !locks.eggs.has(e.id) })));
      } },
    mythicCommand(mythicChoices),
  ],
  components: [
    { prefix: 'hatch',
      canUpdatePlayer: (_ctx, i) => !i.customId.startsWith('hatch:eggs:') ||
        (i.customId.split(':')[2] === i.user.id && privateSource(i)),
      async execute(ctx, i, prepareAction) {
        const [, action, a2, a3] = i.customId.split(':');
        if (action === 'receipts') {
          try { await hatchReceiptButton(ctx, i); }
          catch { throw new Error('Private hatch receipt lookup failed'); }
          return;
        }
        if (action === 'eggs') {
          if (!privateSource(i)) {
            await i.reply({ content: 'Open /eggs for a fresh private list.', flags: MessageFlags.Ephemeral });
            return;
          }
          if (i.user.id !== a2) { await i.reply({ content: 'Not your list.', flags: MessageFlags.Ephemeral }); return; }
          const eggs = ctx.db.select().from(schema.eggs).where(eq(schema.eggs.userId, i.user.id)).all();
          const payload = eggListPayload(eggs, ctx.now(), i.user.id, Number(a3), locksFor(ctx, i.user.id).eggs);
          payload.components.push(...hatchReceiptRows(ctx, 'hatch', i.user.id));
          await i.update({ ...payload, attachments: [] });
          return;
        }
        if (action === 'inc') {
          // These buttons can also sit on public purchase or breeding cards.
          // The owner is checked here,
          // explicitly, before any read. incubateEgg's own (id, userId) filter would
          // refuse a bystander too — it resolves the egg against the CALLER, so a
          // bystander's click finds no row — but it refuses with "You do not own that
          // egg.", which is true and the wrong sentence for a click on somebody else's
          // card. This check buys the right MESSAGE, not the write protection.
          if (i.user.id !== a2) {
            await i.reply({ content: 'That is not your egg.', flags: MessageFlags.Ephemeral });
            return;
          }
          // Client-supplied and not even trusted to parse: a malformed segment must not
          // reach the DB lookup as NaN. (It binds fine and misses, so the cost is again
          // the wrong sentence — "You do not own that egg." for a mangled link.)
          const eggId = Number(a3);
          if (!Number.isInteger(eggId)) {
            await i.reply({ content: 'That incubate link is invalid — use `/incubate`.', flags: MessageFlags.Ephemeral });
            return;
          }
          try {
            const egg = incubateEgg(ctx, i.user.id, eggId, i.guildId, prepareAction);
            // i.update, and neither `embeds` nor `attachments` is sent. The message this
            // button sits on carries an egg embed whose image is an attachment:// URL into
            // its own upload: `attachments: []` would drop that upload and leave the embed
            // pointing at nothing, and `embeds: []` would throw the reveal away. On private cards,
            // content and components are replaced. On public cards, only controls change. i.reply would leave the button standing.
            //
            // components is REBUILT from i.message.components — Discord's own record of what
            // is on the card — not cleared outright. Incubate is no longer the only control
            // here: /expedition claim's reply, the exp:claim update and /shop egg's reply each
            // push a sibling (Dig again / Buy another) onto this same array, and `components:
            // []` deleted it along with the spent button. Only the SPENT button (this
            // customId) is dropped; a row left with no surviving children is dropped too,
            // rather than sent as an empty row. Closing the flow by REMOVING the button, not
            // disabling it, still stands — neither router guard reads `disabled`.
            //
            // ActionRowBuilder.from() round-trips a real row cleanly (verified directly
            // against the installed @discordjs/builders: a row built from real API JSON comes
            // back byte-for-byte via .from().toJSON()) — the installed version does not have
            // the addOptions([])-style surprise an earlier task in this plan found elsewhere.
            const components = (i.message?.components ?? [])
              // Only ActionRows of buttons are ever minted onto these cards (see
              // src/core/components.ts's own note on Components V2 containers/sections);
              // filtering to ActionRow narrows i.message.components' broader TopLevelComponent
              // type to the one shape this rebuild handles.
              .filter((row): row is ActionRow<MessageActionRowComponent> => row instanceof ActionRow)
              .map((row) => row.toJSON())
              .map((row) => ({ ...row, components: row.components.filter((c) => (c as { custom_id?: string }).custom_id !== i.customId) }))
              .filter((row) => row.components.length > 0)
              // Cast, not a generic on .from(): row.toJSON()'s declared return type is the
              // whole message-action-row union (button OR select), because ActionRow itself
              // has no opinion on what its message actually carries. Every row this handler
              // ever sees is a single-button row (digAgainRow/buyAnotherRow/incubateRow, the
              // only builders that mint onto these cards) — the assertion documents that fact
              // rather than inventing it.
              .map((row) => ActionRowBuilder.from<ButtonBuilder>(row as APIActionRowComponent<APIButtonComponent>));
            const content = `🥚 Egg #${egg.id} is incubating — ready <t:${Math.floor(egg.hatchesAt! / 1000)}:R>, then \`/hatch egg:${egg.id}\`.`;
            await deliverReceipt(i, content, async () => {
              if (privateSource(i)) {
                await i.update({ content, components });
              } else {
                // Remove the spent control without publishing the player's receipt.
                await i.update({ components });
                await i.followUp({ content, flags: MessageFlags.Ephemeral });
              }
            });
          } catch (e) {
            if (e instanceof HatcheryError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral }); else throw e;
          }
          return;
        }
        // deferUpdate, never a bare return: a bare return paints "This interaction failed"
        // after 3 seconds, and a stale id from an older deploy lands right here.
        if (action !== 'crack') { await i.deferUpdate(); return; }
        const idStr = a2;
        try {
          const { species, dinoId, traits, firstDiscovery, starterLot, reservedPaddock, housing } = hatchEgg(ctx, i.user.id, Number(idStr), prepareAction);
          const payload = revealPayload(species, Number(idStr), firstDiscovery);
          payload.embeds[0].addFields({ name: '🧬 Traits', value: traitLines(traits), inline: false });
          // CROSS-MODULE mint, so it is gated on park being enabled: ModuleRegistry resolves
          // a component's handler only among ENABLED modules (src/core/modules.ts), and a
          // park: id minted while park is off is a button that silently answers nothing. The
          // gate belongs at the MINT — the handler lives in the module that may be absent, so
          // it cannot possibly refuse on its own behalf.
          if (starterLot) payload.embeds[0].addFields({ name: 'First hatch', value: `Your free **${starterLot.name}** is ready in lot #${starterLot.id}. Assign your dinosaur to move it in.` });
          if (reservedPaddock) payload.embeds[0].addFields({ name: 'First hatch', value: ctx.config.modules.park
            ? `Your free **${reservedPaddock}** is saved. When a lot opens, use \`/park claim-paddock\`.`
            : `Your free **${reservedPaddock}** is saved until park building is available.` });
          if (housing) {
            const { park, eligible } = housing;
            // PUSHED, never assigned: revealPayload's empty components array is what this
            // i.update uses to strip the crack button, and an assignment would work by
            // accident today and break the moment revealPayload mints a row of its own.
            if (eligible.length || !reservedPaddock) {
              payload.components.push(assignRow(i.user.id, dinoId, eligible, hatchControlKey(ctx, park, i.message.id)));
            }
            // The footer is decided HERE, beside the control, because it is a function of
            // which of assignRow's three shapes was just minted — something revealPayload
            // cannot see. With an Assign control on the card, "Next: /dino assign" was the
            // exact instruction this change exists to replace, so it goes. With only "Build a
            // paddock", the pointer is still the step AFTER building, so it stays.
            if (eligible.length === 0 && !reservedPaddock) {
              payload.embeds[0].setFooter({
                text: 'Build a paddock, then /dino assign — unassigned dinos earn nothing.',
              });
            }
          }
          const back = hubReceiptNavigation(i, ctx.config.modules.hub);
          payload.components.push(...back.rows);
          await i.update(back.fromHub ? { ...payload, content: '' } : payload);
        } catch (e) {
          if (e instanceof HatcheryError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral }); else throw e;
        }
      } },
    { prefix: 'mythic', async execute(ctx, i, prepareAction) {
        const parts = i.customId.split(':');
        const [, action, uid, speciesId, price, park] = parts;
        if (action === 'confirm' || (action === 'buy' && (!park || !i.message.flags?.has(MessageFlags.Ephemeral)))) {
          await i.reply({ content: 'This older confirmation has expired. Open /mythic for a fresh quote.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (action !== 'buy' || parts.length !== 6 || !/^\d+$/.test(price) || !mythicChoices.some(s => s.value === speciesId)) { await i.deferUpdate(); return; }
        if (uid !== i.user.id) { await i.reply({ content: 'That is not your purchase.', flags: MessageFlags.Ephemeral }); return; }
        try {
          const egg = buyMythicEgg(ctx, uid, speciesId, { messageId: i.message.id, price: Number(price), park }, prepareAction);
          await deliverEggReceipt(i, egg.id, () => i.update({
            // `/incubate egg:<id>`, never `/incubate <id>`: the option is NAMED, so the old
            // text was not valid Discord syntax.
            content: `🌟 A Mythic **${getSpecies(egg.speciesId!).name}** egg is yours (#${egg.id})! Incubate it with \`/incubate egg:${egg.id}\`.`,
            // No ctx.config.modules gate here, unlike the expedition, shop and gene lab
            // mints: hatch:inc is handled by the `hatch` component in THIS module, so a
            // disabled hatchery module means this handler never ran either. A gate would be
            // a condition that cannot be false.
            components: [incubateRow(i.user.id, egg.id)],
          }));
        } catch (e) {
          if (e instanceof UsedEggConfirmation) await deliverEggReceipt(i, e.eggId, () => i.reply({ content: e.message, flags: MessageFlags.Ephemeral }));
          else if (e instanceof ShardError || e instanceof EggReceiptError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          else if (e instanceof InsufficientFundsError) await i.reply({ content: `Not enough shards — a Mythic egg ${shortfallLine(e)}.`, flags: MessageFlags.Ephemeral });
          else throw e;
        }
      } },
  ],
};
