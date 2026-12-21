import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import type { ModuleManifest } from '../../core/modules.js';
import { schema } from '../../core/db/index.js';
import { getOrCreateUser } from '../park/service.js';
import { getSpecies } from '../../data/species/index.js';
import { locksFor } from '../../core/locks.js';
import { InsufficientFundsError, shortfallLine } from '../../core/economy.js';
import { matches, respondRanked } from '../../core/autocomplete.js';
import { settleEscapes } from '../park/escapes.js';
import { traitDefs } from '../../data/traits.js';
import { SPLICE_SHARD_COST, breedableRarity } from '../../data/breeding.js';
import {
  startBreeding, previewPairing, claimBreeding, activeBreedings, breedCooldowns, BreedError,
} from './service.js';
import { confirmSplice, previewSplice } from './splice-order.js';
import { confirmPayload, statusPayload, claimPayload, splicePreviewPayload, spliceReceiptRow, splicedPayload } from './embeds.js';
import { incubateRow } from '../hatchery/embeds.js';

// Autocomplete labels use TraitDef.fallback, never emojiTag — Discord renders a
// custom tag as literal text in a suggestion list.
function parentLabel(id: number, speciesName: string, traits: string[], state: string): string {
  const marks = traitDefs(traits).map((t) => t.fallback).join('');
  return `🦖 #${id} ${speciesName}${marks ? ` ${marks}` : ''}${state}`;
}

export const geneLabModule: ModuleManifest = {
  name: 'genelab',
  commands: [
    {
      data: new SlashCommandBuilder().setName('breed').setDescription('Pair two dinos in the Gene Lab')
        .addSubcommand((s) => s.setName('start').setDescription('Pair two dinos')
          .addIntegerOption((o) => o.setName('parent-a').setDescription('First parent').setRequired(true).setAutocomplete(true))
          .addIntegerOption((o) => o.setName('parent-b').setDescription('Second parent').setRequired(true).setAutocomplete(true)))
        .addSubcommand((s) => s.setName('status').setDescription('Check your Gene Lab'))
        .addSubcommand((s) => s.setName('claim').setDescription('Claim a finished pairing')),

      async autocomplete(ctx, i) {
        if (i.options.getSubcommand() !== 'start') { await i.respond([]); return; }
        const userId = i.user.id;
        // Read-only: no getOrCreateUser. settleEscapes is the one permitted write,
        // and it crashes for an unknown user — so guard on the row existing first.
        const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
        if (!user) { await i.respond([]); return; }
        settleEscapes(ctx, userId);

        const dinos = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, userId)).all();
        const locks = locksFor(ctx, userId);
        const cooldowns = breedCooldowns(ctx, userId);
        const now = ctx.now();
        const focusedName = i.options.getFocused(true).name;
        const otherRaw = i.options.get(focusedName === 'parent-a' ? 'parent-b' : 'parent-a');
        const otherId = otherRaw ? Number(otherRaw.value) : 0;
        const other = dinos.find((d) => d.id === otherId);
        const otherSpecies = other ? getSpecies(other.speciesId) : null;
        const q = String(i.options.getFocused());

        // Absolute disqualifiers — states that make a dino unbreedable no matter
        // what the OTHER parent turns out to be — are excluded outright, not
        // merely marked invalid: mirrors tradeableDinos (src/modules/trading/
        // index.ts), which hard-filters locked, escaped AND mythic in one
        // .filter(), and battle fight's separate `taken` + escaped filters.
        // Rarity/diet mismatch against the other parent stays visible-but-invalid
        // below — that state is relative to what's already picked, not an
        // absolute property of the dino, so showing it tells the player why
        // THIS pick is greyed out.
        await respondRanked(i, dinos
          .map((d) => ({ d, s: getSpecies(d.speciesId) }))
          .filter(({ d, s }) => !locks.dinos.has(d.id) && (cooldowns.get(d.id) ?? 0) <= now
            && d.escapedAt === null && breedableRarity(s.rarity))
          .filter(({ d, s }) => matches(q, d.id, s.name, d.nickname))
          .map(({ d, s }) => {
            let state = '';
            let valid = true;
            if (d.id === otherId) { state = ' — already picked'; valid = false; }
            else if (d.lotId === null) { state = ' — needs a paddock'; valid = false; }
            else if (otherSpecies && (otherSpecies.rarity !== s.rarity || otherSpecies.diet !== s.diet)) {
              state = ' — does not match the other parent'; valid = false;
            }
            return { value: d.id, valid, label: parentLabel(d.id, s.name, d.traits, state) };
          }));
      },

      async execute(ctx, i, prepareAction) {
        const sub = i.options.getSubcommand();
        try {
          // Capture one park and clock for the command. Do not keep the writer
          // while building attachments or waiting on Discord.
          const result = ctx.db.transaction(() => {
            const now = ctx.now();
            const game = { ...ctx, now: () => now };
            getOrCreateUser(game, i.user.id, i.user.displayName);
            const action = { ...(prepareAction?.(now) ?? game), now: game.now };
            if (sub === 'start') {
              try {
                const preview = previewPairing(action, i.user.id, i.options.getInteger('parent-a', true),
                  i.options.getInteger('parent-b', true), i.guildId);
                return { kind: 'preview', preview } as const;
              } catch (error) {
                // An invalid first pairing still opens the player's starter park.
                if (error instanceof BreedError) return { kind: 'refused', message: error.message } as const;
                throw error;
              }
            }
            const rows = activeBreedings(action, i.user.id).map(b => ({ ...b, ready: b.readyAt <= now }));
            if (sub === 'status') return { kind: 'status', rows } as const;
            const ready = rows.filter(b => b.ready).sort((x, y) => x.readyAt - y.readyAt);
            if (!ready.length) return { kind: 'empty' } as const;
            const claim = claimBreeding(action, i.user.id, ready[0].id);
            return { kind: 'claimed', ...claim, remaining: ready.length - 1 } as const;
          }, { behavior: 'immediate' });
          if (result.kind === 'refused') {
            await i.reply({ content: result.message, flags: MessageFlags.Ephemeral });
          } else if (result.kind === 'preview') {
            await i.reply({ ...confirmPayload(result.preview), flags: MessageFlags.Ephemeral });
          } else if (result.kind === 'status') {
            await i.reply({ ...statusPayload(result.rows, i.user.id), flags: MessageFlags.Ephemeral });
          } else if (result.kind === 'empty') {
            await i.reply({ content: 'Nothing to claim — no breeding has finished.', flags: MessageFlags.Ephemeral });
          } else {
            const { egg, upgraded, remaining } = result;
            const payload = claimPayload({
              rarity: egg.rarity, traits: egg.traits, upgraded,
              speciesName: egg.speciesId ? getSpecies(egg.speciesId).name : null,
              remaining, eggId: egg.id, userId: i.user.id,
            });
            // Cross-module mint: hatch:inc is handled in the HATCHERY module and
            // ModuleRegistry.findComponent searches only enabled modules, so with
            // "hatchery": false this row would be a control nothing answers. Pushed onto
            // whatever the builder returned rather than assigned, so a future control added
            // inside claimPayload survives this line.
            if (ctx.config.modules.hatchery) (payload.components ??= []).push(incubateRow(i.user.id, egg.id));
            await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
          }
        } catch (e) {
          if (e instanceof BreedError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          // Backstop only: startBreeding pre-checks affordability OUTSIDE its transaction and
          // throws a BreedError already carrying both numbers, so nothing the current code
          // accepts reaches this arm. Rendered the same way as the reachable sites so it
          // cannot rot into a different shape if that pre-check is ever relaxed.
          else if (e instanceof InsufficientFundsError) await i.reply({ content: `Not enough cash — this pairing ${shortfallLine(e)}.`, flags: MessageFlags.Ephemeral });
          else throw e;
        }
      },
    },
    {
      data: new SlashCommandBuilder().setName('splice').setDescription(`Re-roll one trait slot on a dino — costs ${SPLICE_SHARD_COST} shards`)
        .addIntegerOption((o) => o.setName('dino').setDescription('Dino id from /dino list').setRequired(true).setAutocomplete(true))
        .addIntegerOption((o) => o.setName('slot').setDescription('Which trait slot to re-roll').setRequired(true)
          .addChoices({ name: '1', value: 1 }, { name: '2', value: 2 })),

      async autocomplete(ctx, i) {
        const userId = i.user.id;
        // Read-only: no getOrCreateUser. settleEscapes is the one permitted write,
        // and it crashes for an unknown user — so guard on the row existing first.
        const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
        if (!user) { await i.respond([]); return; }
        settleEscapes(ctx, userId);

        const locks = locksFor(ctx, userId);
        const q = String(i.options.getFocused());
        // /splice has no pair-relative state (unlike /breed start's rarity/diet match) —
        // the hard filter IS the whole filter. Mirrors tradeableDinos (src/modules/
        // trading/index.ts:37-44): locked and escaped are absolute disqualifiers, a
        // dino that can never be spliced right now is noise, not a greyed-out option.
        // Unlike tradeableDinos, Mythic stays IN the list: spliceDino places no rarity
        // gate (see src/modules/genelab/service.ts), so hiding it here would be a UI
        // restriction the service does not itself enforce.
        await respondRanked(i, ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, userId)).all()
          .filter((d) => !locks.dinos.has(d.id) && d.escapedAt === null)
          .map((d) => ({ d, s: getSpecies(d.speciesId) }))
          .filter(({ d, s }) => matches(q, d.id, s.name, d.nickname))
          .map(({ d, s }) => ({ value: d.id, valid: true, label: parentLabel(d.id, s.name, d.traits, '') })));
      },

      async execute(ctx, i, prepareAction) {
        const dinoId = i.options.getInteger('dino', true);
        const slot = i.options.getInteger('slot', true) - 1;
        const preview = previewSplice(ctx, i.user.id, i.user.displayName, dinoId, slot, prepareAction);
        if ('error' in preview) {
          await i.reply({ content: preview.error, flags: MessageFlags.Ephemeral });
          return;
        }
        await i.reply({ ...splicePreviewPayload({
          ...preview, speciesName: getSpecies(preview.speciesId).name,
        }), flags: MessageFlags.Ephemeral });
      },
    },
  ],
  components: [
    {
      prefix: 'breed',
      async execute(ctx, i, prepareAction) {
        const [, action, aRaw] = i.customId.split(':');
        if (action === 'claim') {
          const id = Number(aRaw);
          if (!/^breed:claim:[1-9]\d*$/.test(i.customId) || !Number.isSafeInteger(id)) {
            await i.reply({ content: 'That claim link is invalid — use `/breed claim`.', flags: MessageFlags.Ephemeral });
            return;
          }
          try {
            // claimBreeding filters on (id, userId), so ownership is enforced server-side
            // exactly as it is for the slash command — the customId is never trusted.
            const { egg } = claimBreeding(ctx, i.user.id, id, prepareAction);
            // Same cross-module gate as the slash reply above. A named local rather than an
            // inline array so the mint decision is visible in a diff; no other task in this
            // plan pushes onto this one, which is why the ternary is safe here.
            const rows = ctx.config.modules.hatchery ? [incubateRow(i.user.id, egg.id)] : [];
            // A channel reminder may be public. Never put egg details on that message.
            await i.reply({
              content: `🧬 Claimed — a **${egg.rarity}** egg is yours. Incubate it with \`/incubate egg:${egg.id}\`.`,
              components: rows, flags: MessageFlags.Ephemeral,
            });
          } catch (e) {
            if (e instanceof BreedError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
            else throw e;
          }
          return;
        }
        const match = /^breed:pair:([1-9]\d*):([1-9]\d*):([\w-]{22})$/.exec(i.customId);
        if (!match || !i.message.flags.has(MessageFlags.Ephemeral)
          || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2]))) {
          await i.reply({ content: 'Open /breed start for a new private preview.', flags: MessageFlags.Ephemeral });
          return;
        }
        try {
          startBreeding(ctx, i.user.id, Number(match[1]), Number(match[2]), i.guildId, {
            order: { messageId: i.message.id, quote: match[3], prepareAction },
          });
          const content = '🧬 Pairing started — check `/breed status`.';
          try {
            await i.update({ content, embeds: [], components: [], attachments: [] });
          } catch {
            const receipt = { content, flags: MessageFlags.Ephemeral as const };
            if (i.deferred || i.replied) await i.followUp(receipt);
            else await i.reply(receipt);
          }
        } catch (e) {
          if (e instanceof BreedError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          // Backstop only, same reason as /breed's arm above.
          else if (e instanceof InsufficientFundsError) await i.reply({ content: `Not enough cash — this pairing ${shortfallLine(e)}.`, flags: MessageFlags.Ephemeral });
          else throw e;
        }
      },
    },
    {
      prefix: 'splice',
      async execute(ctx, i, prepareAction) {
        // Updating a public or legacy card could expose a player's new traits.
        const match = /^splice:(confirm2|receipt):([1-9]\d*):([01]):([\w-]{22})$/.exec(i.customId);
        if (!match || !i.message.flags.has(MessageFlags.Ephemeral)) {
          await i.reply({ content: 'Open /splice for a new private preview.', flags: MessageFlags.Ephemeral });
          return;
        }
        const receiptOnly = match[1] === 'receipt';
        const dinoId = Number(match[2]), slot = Number(match[3]), quote = match[4];
        let result;
        try {
          result = confirmSplice(ctx, i.user.id, { messageId: i.message.id, dinoId, slot, quote, receiptOnly }, prepareAction);
        } catch (e) {
          if (e instanceof BreedError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          else if (e instanceof InsufficientFundsError) await i.reply({ content: `Not enough shards — this splice ${shortfallLine(e)}.`, flags: MessageFlags.Ephemeral });
          else throw e;
          return;
        }
        const { before, after, speciesId, replay } = result;
        const card = splicedPayload({ dinoId, speciesName: getSpecies(speciesId).name, before, after, slot });
        const receipt = `Receipt #${result.receiptId} · ${result.cost} shards.`;
        const content = replay ? `${receipt} Original splice result. No additional charge.` : `${receipt} Open /splice for another roll.`;
        if (receiptOnly) {
          await i.reply({ ...card, content, flags: MessageFlags.Ephemeral });
          return;
        }
        try {
          await i.update({ ...card, content, components: [spliceReceiptRow(dinoId, slot, quote)], attachments: [] });
        } catch {
          // The payment and receipt have committed. Reuse the outcome even
          // when Discord accepted the edit but lost its acknowledgement.
          const fallback = { ...card, content, flags: MessageFlags.Ephemeral as const };
          if (i.deferred || i.replied) await i.followUp(fallback);
          else await i.reply(fallback);
        }
      },
    },
  ],
};
