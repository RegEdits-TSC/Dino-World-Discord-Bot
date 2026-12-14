import { individualName } from '../../core/text.js';
import { escapeMarkdown, SlashCommandBuilder, MessageFlags, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, type AttachmentBuilder } from 'discord.js';
import { and, eq } from 'drizzle-orm';
import type { ModuleManifest } from '../../core/modules.js';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { handleRescueList, openRescueList } from './rescue-list.js';
import { parkControlKey } from '../park/control-key.js';
import { getOrCreateUser, toClockDinos } from '../park/service.js';
import { settleEscapes } from '../park/escapes.js';
import { feedDino, feedAll, feedFromCard, mealRequestState, EXPIRED_MEALS, previewStoredMeals, feedSkipReport, rescueDino, feedCostFor, CareError } from './service.js';
import { InsufficientFundsError, shortfallLine } from '../../core/economy.js';
import { REGULAR_MEAL_MAX } from '../../data/care.js';
import { currentHunger, escapeMoment, hungerAgeMs } from '../../core/clock.js';
import { getSpecies } from '../../data/species/index.js';
import { FOODS, foodsForDiet, type FoodId } from '../../data/foods.js';
import { matches, respondRanked, emptyRow, dinoLabel, VERY_HUNGRY_MS } from '../../core/autocomplete.js';
import { emojiTag } from '../../core/emojis.js';
import { assetImage, attach } from '../../core/images.js';

// Care replies carry a banner: care_neglect.webp when any of the player's non-escaped
// dinos has gone unfed past the VERY HUNGRY threshold, care.webp otherwise.
//
// userId seeds the banner: a banner has no object to key on, so it keys on who is
// looking, and each player gets one stable face of this surface. The seed rides the
// WHOLE ternary, including the care_neglect arm, which ships no -vN siblings today:
// assetImage returns the base file unchanged when a name has no faces (see
// pickVariant's `count === 0` early return in src/core/images.ts), so that arm's seed
// is a contract no-op rather than a mistake — and it starts working on its own the day
// care_neglect-v2 ships, with no edit here. One call also keeps this readable; what
// must never happen is hoisting the NAME into a `const`, which
// tests/images.test.ts's banner-name scrape cannot follow.
function hasNeglectedDino(ctx: Ctx, userId: string) {
  const now = ctx.now();
  const dinos = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, userId)).all();
  return dinos.some((d) => d.escapedAt === null && hungerAgeMs(d, now) >= VERY_HUNGRY_MS);
}

function carePayload(ctx: Ctx, userId: string, description: string, neglected = hasNeglectedDino(ctx, userId)) {
  const embed = new EmbedBuilder().setTitle(`${emojiTag('dw_food')} Care`).setColor(0x3ba55c).setDescription(description);
  const payload: { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] } = { embeds: [embed] };
  attach(embed, payload, 'image', assetImage('banners', neglected ? 'care_neglect' : 'care', userId));
  return payload;
}

// /rescue success carries the rescue banner; the two failure branches stay
// content-only ephemerals (care.test.ts pins them via replyText).
//
// A rescued dino comes back at roughly half comfort and drains from there, so feeding is the
// next move and it ships as a control. ONE CLICK, NO CONFIRM: the park:feedall button on
// /park view (src/modules/park/embeds.ts) has consumed food on a single click since it
// shipped, and it is safe there because feedAll skips a dino already at 100. The handler on
// the care component below reproduces that skip before it spends anything, which is what
// makes the two genuinely equivalent — the confirm rule in this feature is scoped to CASH.
//
// Keep the owner and animal bound even on a private reply.
function rescuePayload(speciesName: string, fee: number, userId: string, dinoId: number) {
  const embed = new EmbedBuilder().setTitle('🪝 Rescue').setColor(0x3ba55c)
    .setDescription(`Recaptured your ${speciesName} for ${fee.toLocaleString()} cash.`);
  // A named local that is PUSHED onto, never an array assigned wholesale: the next task to
  // add a row to this reply must be able to join it rather than rewrite this expression.
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`care:feed:${userId}:${dinoId}`)
      .setLabel('🍖 Feed it').setStyle(ButtonStyle.Success)));
  const payload: {
    embeds: EmbedBuilder[];
    components: ActionRowBuilder<ButtonBuilder>[];
    files?: AttachmentBuilder[];
  } = { embeds: [embed], components: rows };
  attach(embed, payload, 'image', assetImage('banners', 'rescue'));
  return payload;
}

// Autocomplete-safe dino listing: settleEscapes crashes for users with no row
// (toClockDinos uses .get()!), so guard on row existence and never create one here.
function settledDinos(ctx: Ctx, userId: string) {
  const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
  if (!user) return null;
  settleEscapes(ctx, userId);
  return ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, userId)).all();
}

function foodAmounts(amounts: Partial<Record<FoodId, number>>) {
  return Object.entries(amounts).map(([id, n]) => `${n} ${FOODS[id as FoodId].name}`).join(', ') || 'none';
}

export const careModule: ModuleManifest = {
  name: 'care',
  commands: [
    { data: new SlashCommandBuilder().setName('feed').setDescription('Feed your dinos')
        .addSubcommand((s) => s.setName('one').setDescription('Feed a single dino')
          .addIntegerOption((o) => o.setName('dino').setDescription('Dino — type to search').setRequired(true).setAutocomplete(true))
          .addStringOption((o) => o.setName('food').setDescription('Food — leave empty to auto-pick the cheapest').setAutocomplete(true)))
        .addSubcommand((s) => s.setName('all').setDescription('Feed hungry housed dinos first')
          .addBooleanOption(o => o.setName('include_stored').setDescription('Preview the extra food for hungry stored dinos before spending'))),
      async execute(ctx, i, prepareAction) {
        const bulk = i.options.getSubcommand() === 'all';
        const includeStored = bulk && i.options.getBoolean('include_stored');
        try {
          if (bulk) {
            const owner = i.user.id;
            const origin = parkControlKey(ctx, owner);
            await i.deferReply({ flags: MessageFlags.Ephemeral });
            const meal = ctx.db.transaction(() => {
              if (!origin) throw new CareError('Meal request expired. Open your park with /hub first. No food spent.');
              const state = mealRequestState(ctx, owner, i.createdTimestamp);
              if (origin !== parkControlKey(ctx, owner) || state === 'expired') throw new CareError(EXPIRED_MEALS);
              if (state === 'review') {
                const now = ctx.now();
                const quote = previewStoredMeals({ ...ctx, now: () => now }, owner, !!includeStored);
                if (includeStored || quote.fed) return { quote };
                // No stored escape stamps on a read-only preview. Use the same
                // effective escape deadline as the meal planner.
                const { dinos, clockDinos } = toClockDinos(ctx, owner);
                const neglected = dinos.some((d, n) => escapeMoment(clockDinos[n], now) === null
                  && hungerAgeMs(d, now) >= VERY_HUNGRY_MS);
                return { quote, neglected };
              }
              settleEscapes(ctx, owner);
              if (includeStored) {
                prepareAction?.();
                return { quote: previewStoredMeals(ctx, owner) };
              }
              const result = feedAll(ctx, owner, undefined, prepareAction);
              return { result, report: feedSkipReport(ctx, owner, result.skipped), neglected: hasNeglectedDino(ctx, owner) };
            }, { behavior: 'immediate' });
            if (meal.quote) {
              const { quote } = meal;
              if (!includeStored && !quote.fed) {
                await i.editReply(carePayload(ctx, owner, quote.shortage
                  || `No hungry housed dinosaurs. Meals start at ${REGULAR_MEAL_MAX}% or lower. To include stored dinosaurs, choose include_stored.`, meal.neglected));
                return;
              }
              const button = new ButtonBuilder().setCustomId(`care:bulk:${i.user.id}:${quote.key}`)
                .setLabel('Confirm meals').setStyle(ButtonStyle.Primary);
              await i.editReply({ content: `Meals for ${quote.fed - quote.stored} housed and ${quote.stored} stored dinosaurs. `
                  + `Extra for stored: ${foodAmounts(quote.extra)}. Total: ${foodAmounts(quote.total)}. `
                  + `${quote.skipped} hungry dinosaurs lack a meal.` + (quote.shortage ? `\n\n${quote.shortage}` : ''),
                components: quote.fed ? [new ActionRowBuilder<ButtonBuilder>().addComponents(button)] : [] });
              return;
            }
            const { fed, skipped, spent } = meal.result;
            const spentText = Object.entries(spent)
              .map(([id, q]) => `−${q} ${FOODS[id as FoodId].name}`).join(', ');
            const msg = fed.length ? `Fed ${fed.length} dino(s) (${spentText}).` : (skipped.length ? 'No housed meals could be served.' : `No hungry housed dinosaurs. Meals start at ${REGULAR_MEAL_MAX}% or lower. To include stored dinosaurs, choose include_stored.`);
            const { report } = meal;
            await i.editReply(carePayload(ctx, i.user.id, report ? `${msg}\n\n${report}` : msg, meal.neglected));
          } else {
            getOrCreateUser(ctx, i.user.id, i.user.displayName);
            settleEscapes(ctx, i.user.id);
            const { name, food, cost, topUp } = feedDino(ctx, i.user.id,
              i.options.getInteger('dino', true), i.options.getString('food') ?? undefined);
            await i.reply({ ...carePayload(ctx, i.user.id, `Fed your ${escapeMarkdown(name)} (−${cost} ${food.name}).${topUp ? ' Premium top-up without care credit.' : ''}`), flags: MessageFlags.Ephemeral });
          }
        } catch (e) {
          let content: string;
          if (e instanceof CareError) content = e.message;
          else if (e instanceof InsufficientFundsError) {
            const what = e.foodId ? FOODS[e.foodId].name : e.wallet;
            content = `Not enough ${what} — ${shortfallLine(e)}. Buy more with /shop food.`;
          } else throw e;
          if (!i.deferred) await i.reply({ content, flags: MessageFlags.Ephemeral });
          else await i.editReply({ content });
        }
      },
      async autocomplete(ctx, i) {
        if (i.options.getSubcommand() !== 'one') { await i.respond([]); return; }
        const focused = i.options.getFocused(true);
        if (focused.name === 'food') {
          const dinoId = i.options.get('dino')?.value;
          if (dinoId == null) { await i.respond([{ name: 'Pick the dino option first', value: '-' }]); return; }
          const dino = ctx.db.select().from(schema.dinos)
            .where(and(eq(schema.dinos.id, Number(dinoId)), eq(schema.dinos.userId, i.user.id))).get();
          if (!dino) { await i.respond([{ name: 'Pick the dino option first', value: '-' }]); return; }
          const species = getSpecies(dino.speciesId);
          // Routed through feedCostFor, not a raw RARITY table read: on an event
          // day (Heat Wave/Cold Snap scale feedCost, Gluttonous/Thrifty compose
          // with it) the raw table value quotes the wrong cost, so an
          // affordable food can render "not enough" (or vice versa) and
          // feedDino — which DOES call feedCostFor — then disagrees with what
          // this menu just showed. Pure and read-only: safe in an autocomplete
          // provider.
          const now = ctx.now();
          const cost = feedCostFor(species.rarity, dino.traits, now);
          const fullness = currentHunger(dino, now);
          const inv = ctx.economy.getFoodInventory(i.user.id);
          const q = String(focused.value);
          await respondRanked(i, foodsForDiet(species.diet)
            .filter((f) => matches(q, f.id, f.name))
            .map((f) => {
              const held = inv[f.id] ?? 0;
              const affordable = held >= cost;
              const status = fullness >= f.fillTo ? ', already full'
                : fullness <= REGULAR_MEAL_MAX ? '' : f.tier === 1 ? `, wait for ${REGULAR_MEAL_MAX}%` : ', no care credit';
              // Unicode fallback only: custom emoji tags render as literal text in autocomplete.
              return { value: f.id, valid: affordable && fullness < f.fillTo && (f.tier > 1 || fullness <= REGULAR_MEAL_MAX),
                label: `${f.fallback} ${f.name} ×${held} — costs ${cost}, fills ${f.fillTo}${status}${affordable ? '' : ', not enough'}` };
            }));
          return;
        }
        const dinos = settledDinos(ctx, i.user.id);
        if (!dinos?.length) { await respondRanked(i, [emptyRow('No dinos — hatch an egg first', 0)]); return; }
        const q = String(focused.value);
        const now = ctx.now();
        await respondRanked(i, dinos
          .map((d) => ({ d, species: getSpecies(d.speciesId) }))
          .filter(({ d, species }) => matches(q, d.id, d.nickname, species.name, species.rarity))
          .sort((a, b) => currentHunger(a.d, now)
                        - currentHunger(b.d, now))
          .map(({ d, species }) => {
            const label = dinoLabel(d, species, now, individualName(d.nickname, species.name));
            if (d.escapedAt !== null) return { value: d.id, label, valid: false };
            const cost = feedCostFor(species.rarity, d.traits, now);
            return { value: d.id, label: `${cost} food · ${label}`, valid: true };
          }));
      } },
    { data: new SlashCommandBuilder().setName('rescue').setDescription('Open your private rescue list or recapture one dinosaur')
        .addIntegerOption((o) => o.setName('dino').setDescription('Recapture this dinosaur immediately').setAutocomplete(true)),
      async execute(ctx, i) {
        getOrCreateUser(ctx, i.user.id, i.user.displayName);
        settleEscapes(ctx, i.user.id);
        try {
          const dinoId = i.options.getInteger('dino');
          if (dinoId === null) { await openRescueList(ctx, i); return; }
          const { name, fee } = rescueDino(ctx, i.user.id, dinoId);
          await i.reply({ ...rescuePayload(escapeMarkdown(name), fee, i.user.id, dinoId), flags: MessageFlags.Ephemeral });
        } catch (e) {
          if (e instanceof CareError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          else if (e instanceof InsufficientFundsError) await i.reply({ content: `Not enough cash — that recapture ${shortfallLine(e)}.`, flags: MessageFlags.Ephemeral });
          else throw e;
        }
      },
      async autocomplete(ctx, i) {
        const dinos = settledDinos(ctx, i.user.id);
        if (!dinos?.length) { await respondRanked(i, [emptyRow('No dinos — hatch an egg first', 0)]); return; }
        const q = String(i.options.getFocused());
        const now = ctx.now();
        await respondRanked(i, dinos
          .map((d) => ({ d, species: getSpecies(d.speciesId) }))
          .filter(({ d, species }) => matches(q, d.id, d.nickname, species.name, species.rarity))
          .map(({ d, species }) => ({ value: d.id, label: dinoLabel(d, species, now, individualName(d.nickname, species.name)), valid: d.escapedAt !== null })));
      } },
  ],
  selects: [{ prefix: 'rescuelist', execute: handleRescueList }],
  components: [
    {
      // The care module's first component prefix. It must be the FIRST customId segment and
      // nothing more: findComponent resolves on customId.split(':')[0] (src/core/modules.ts),
      // so 'care:feed' here would match nothing and this button would be dead in production
      // while every direct-execute test still passed.
      prefix: 'care',
      canUpdatePlayer(_ctx, i) {
        const [, action, owner] = i.customId.split(':');
        return owner === i.user.id && (action === 'feed' || action === 'bulk')
          && i.message.flags?.has(MessageFlags.Ephemeral) === true;
      },
      async execute(ctx, i, prepareAction) {
        const [, action, uid, dinoIdRaw] = i.customId.split(':');
        // deferUpdate, never a bare return — a bare return paints "This interaction failed"
        // after three seconds, and a stale id from an older deploy lands right here.
        // Old public rescue messages must never be updated with a name or food cost.
        if ((action === 'feed' || action === 'bulk') && !i.message.flags?.has(MessageFlags.Ephemeral)) {
          await i.reply({ content: 'Open /feed for a fresh private meal.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (action === 'bulk') {
          if (i.user.id !== uid) { await i.reply({ content: 'This meal plan belongs to another player.', flags: MessageFlags.Ephemeral }); return; }
          if (!/^(?:h\.)?[A-Za-z0-9_-]{22}$/.test(dinoIdRaw ?? '')) { await i.deferUpdate(); return; }
          // The stored meal quote already includes the issuing park key.
          const origin = parkControlKey(ctx, uid);
          await i.deferUpdate();
          try {
            const result = feedFromCard(ctx, uid, origin, prepareAction, dinoIdRaw);
            if (!result) throw new CareError(EXPIRED_MEALS);
            const receipt = `Fed ${result.fed.length} dinosaurs. Food spent: ${foodAmounts(result.spent)}.`;
            const skipped = result.report;
            await i.editReply({ content: skipped ? `${receipt}\n\n${skipped}` : receipt, components: [] });
          } catch (err) {
            if (!(err instanceof CareError)) throw err;
            await i.followUp({ content: err.message, flags: MessageFlags.Ephemeral });
          }
          return;
        }
        if (action !== 'feed') { await i.deferUpdate(); return; }
        if (i.user.id !== uid) { await i.reply({ content: 'Not your dino.', flags: MessageFlags.Ephemeral }); return; }
        // No integer guard on the dino segment: Number('nonsense') is NaN, better-sqlite3
        // binds NaN as a legal no-match, and both reads below therefore land on the same
        // not-found arm that answers every other unowned id.
        const dinoId = Number(dinoIdRaw);
        // No getOrCreateUser: the uid was checked against the clicker and the id came off that
        // player's own /rescue reply, so the row exists. settleEscapes matches what /feed one
        // does, and it only ever stamps an escape — it never clears one.
        settleEscapes(ctx, i.user.id);
        // The rescue shortcut uses the same regular meal threshold as Feed all. An explicit
        // premium meal in /feed one can still improve fullness above that threshold.
        const dino = ctx.db.select().from(schema.dinos)
          .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, i.user.id))).get();
        const fullness = dino && currentHunger(dino, ctx.now());
        if (dino && dino.escapedAt === null && fullness !== undefined && fullness > REGULAR_MEAL_MAX) {
          const name = escapeMarkdown(individualName(dino.nickname, getSpecies(dino.speciesId).name));
          await i.update({
            ...carePayload(ctx, i.user.id, fullness >= 100 ? `Your ${name} is already full.`
              : `Your ${name} is above ${REGULAR_MEAL_MAX}% fullness. No food spent.`),
            content: '', components: [], attachments: [],
          });
          return;
        }
        try {
          // No food id, so feedDino auto-picks the cheapest affordable stack and, when there is
          // none, throws a CareError that already names the cost and what is held.
          const { name, food, cost } = feedDino(ctx, i.user.id, dinoId);
          await i.update({
            ...carePayload(ctx, i.user.id, `Fed your ${escapeMarkdown(name)} (−${cost} ${food.name}).`),
            // content: '' because discord.js drops an OMITTED content key and Discord then
            // leaves the message's existing content in place. components: [] strips the spent
            // one-shot button — neither router guard reads `disabled`, so a disabled button is
            // not a lock. attachments: [] because this update replaces a message already
            // carrying rescue.webp, which would otherwise strand as an orphan attachment card
            // beside the care banner.
            content: '', components: [], attachments: [],
          });
        } catch (e) {
          if (e instanceof CareError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          else if (e instanceof InsufficientFundsError) {
            // Backstop only, and deliberately uncovered: this call passes no food id, so
            // feedDino routes through pickFood, which refuses an unaffordable stack with a
            // CareError BEFORE economy.apply is reached — apply cannot overdraw a stack
            // pickFood already proved sufficient. It still renders through shortfallLine, in
            // the same shape the /feed one arm uses, so the §5.1 sweep holds if that changes.
            const what = e.foodId ? FOODS[e.foodId].name : e.wallet;
            await i.reply({
              content: `Not enough ${what} — ${shortfallLine(e)}. Buy more with /shop food.`,
              flags: MessageFlags.Ephemeral,
            });
          }
          else throw e;
        }
      },
    },
    { prefix: 'rescuelist', execute: handleRescueList },
  ],
};
