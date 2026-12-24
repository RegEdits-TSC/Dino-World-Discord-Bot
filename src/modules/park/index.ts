import { InteractionContextType, escapeMarkdown, SlashCommandBuilder, MessageFlags, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { eq, and } from 'drizzle-orm';
import type { ModuleManifest } from '../../core/modules.js';
import { schema } from '../../core/db/index.js';
import { getOrCreateUser, buildLot, finalSlotAlternative, upgradeLot, upgradeCostFor, maxLevelFor, collectIncome, pendingIncome, LotLimitError, BuildQuoteError, UnknownKindError, DuplicateFacilityError, StaleLevelError, toClockDinos, needsAttentionCount, type User, type Lot } from './service.js';
import { parkControlKey, retiredDashboardControl } from './control-key.js';
import { incomeCapAt } from './income.js';
import { EXPIRED_MEALS, feedFromCard, mealReceiptView } from '../care/service.js';
import { settleEscapes } from './escapes.js';
import { AlreadyHousedError, answerAssignment, requestAssignment, STALE_HOUSING, assignDino, unassignDino, decorateLot, listDinos, paddockCapacity, eligiblePaddocks, assignableDinosFor, PADDOCK_FULL, DINO_ESCAPED, AssignError, DietMismatchError, renameDino } from './dinos.js';
import { dashboardPayload, animalsPayload, lotsPayload, prestigePayload, confirmPayload, assignSelectRow, buildDinoRow, buildDinoSelectRow, landmarkPayload, isParkTab, type ParkTab } from './embeds.js';
import { guestsPayload } from '../guests/embeds.js';
import { openShowcase, postShowcase, SHOWCASE_UNAVAILABLE, nextInRing, setTourSharing } from './visit.js';
import { bumpLegacyBest, legacyRank } from './ranks.js';
import { withOwnerMap } from './owner-map.js';
import { deliverReceipt } from '../shop/receipt.js';
import { InsufficientFundsError, shortfallLine } from '../../core/economy.js';
import { buyLandmark, landmarkTierOf, LandmarkMaxedError, LandmarkQuoteError } from './landmarks.js';
import { landmarkFor, MAX_LANDMARK_TIER } from '../../data/landmarks.js';
import { setMotto, setFeaturedDino, featuredFor, ShowcaseError } from './showcase.js';
import { defangLinks } from '../../core/text.js';
import { escapeAt, ESCAPE_WARN_MS } from '../../core/clock.js';
import { PADDOCKS } from '../../data/paddocks.js';
import { replacementButton, replacementSelect, replacementMenu } from './replacement-ui.js';
import { FACILITIES } from '../../data/facilities.js';
import { DECOR, ratedDecorCount, RATING_DECOR_LIMIT } from '../../data/decor.js';
import { FOODS, type FoodId } from '../../data/foods.js';
import { getSpecies } from '../../data/species/index.js';
import { matches, respondRanked, emptyRow, dinoLabel } from '../../core/autocomplete.js';
import { paginate, pageRow } from '../../core/paginate.js';
import { emojiTag, foodEmoji } from '../../core/emojis.js';
import { traitDefs } from '../../data/traits.js';
import type { Ctx } from '../../core/context.js';
import { assetImage, attach } from '../../core/images.js';
import { privateSource, submittedValuesAreOnMessage } from '../../core/components.js';
import { alertAccountKey } from './alert-record.js';
import { attendanceOf } from './attendance.js';
import { earnedTierCount } from '../daily/service.js';
import { seasonBadges } from '../daily/season.js';
import { liveRating, ratingAt } from './rating.js';
import { formatParkRating, lotSlots, nextLotSlot } from '../../data/progression.js';
import type { AttachmentBuilder, ButtonInteraction, InteractionReplyOptions, MessageComponentInteraction } from 'discord.js';

const kindChoices = [...Object.keys(PADDOCKS), ...Object.keys(FACILITIES)]
  .map((k) => ({ name: k.replaceAll('_', ' '), value: k }));

// emojiTag is resolved per call, never at module scope — the app-emoji map only
// loads after client ready.
//
// userId is a seed, not a lookup key: a banner has no object to key on, so it keys on
// who is looking and each player gets one stable face of this surface. It is NOT the
// card owner — park:collect deliberately carries no owner segment and always collects
// the CLICKER's own income, so the clicker is the viewer here.
function collectPayload(amount: number, userId: string) {
  const embed = new EmbedBuilder().setColor(0x3ba55c)
    .setTitle(`${emojiTag('dw_cash')} Park income`)
    .setDescription(amount > 0
      ? `Collected **${amount.toLocaleString()}** cash.`
      : 'Nothing to collect yet — give your dinos time to earn.');
  const payload: { embeds: EmbedBuilder[]; files?: AttachmentBuilder[]; flags: MessageFlags.Ephemeral } =
    { embeds: [embed], flags: MessageFlags.Ephemeral };
  attach(embed, payload, 'image', assetImage('banners', 'collect', userId));
  return payload;
}

function dinoListPayload(ctx: Ctx, userId: string, page: number) {
  const all = listDinos(ctx, userId);
  const { items, page: p, pages } = paginate(all, page);
  const nowMs = ctx.now();
  const lines = items.length
    ? items.map((d) => {
        // Comfort is clamped for display only: the raw value drives income and the
        // escape instant, but "is this animal all right" is a 0-100% question, and
        // docs/gameplay.md states in writing that it does not exceed 100%. The rung
        // gets its own mark so the player can see what the decor bought.
        const comfortPct = Math.round(Math.min(1, d.comfort) * 100);
        const rung = d.enrichment > 1 ? ` · enriched +${Math.round((d.enrichment - 1) * 100)}%` : '';
        const status = d.dino.escapedAt !== null
          ? `${emojiTag('dw_alert')} ESCAPED — /rescue`
          : d.dino.lotId === null ? 'hunger paused' : `${comfortPct}% comfort${rung}`;
        const warn = d.dino.escapedAt === null && d.escapeAt !== null && d.escapeAt - nowMs <= ESCAPE_WARN_MS
          ? ` — ${emojiTag('dw_hunger')} escapes <t:${Math.floor(d.escapeAt / 1000)}:R>` : '';
        const loc = d.dino.lotId ? `lot ${d.dino.lotId}` : 'unassigned';
        const habitat = d.mismatch ? ' — ⚠️ wrong habitat' : '';
        const title = d.dino.nickname ? `${d.dino.nickname} (${d.species.name})` : d.species.name;
        // Compact one-line inline form — never traitLines(): the list is paginated at 10 rows
        // and traitLines()'s one-line-per-trait-plus-blurb block would risk the embed limits
        // that a single trait mark per row stays comfortably under.
        const marks = traitDefs(d.dino.traits).map((t) => `${emojiTag(t.emoji) || t.fallback} ${t.name}`).join(' · ');
        const marksLine = marks ? ` — ${marks}` : '';
        return `#${d.dino.id} ${title} — ${status}${warn}${habitat} — ${loc}${marksLine}`;
      }).join('\n')
    : 'No dinos yet. Hatch one!';
  const embed = new EmbedBuilder().setTitle('🦕 Your dinos').setDescription(lines).setColor(0x3ba55c)
    .setFooter({ text: `Page ${p}/${pages}` });
  const payload: { embeds: EmbedBuilder[]; components: ReturnType<typeof pageRow>[]; files?: AttachmentBuilder[] } =
    { embeds: [embed], components: pages > 1 ? [pageRow('park', 'dinos', userId, p, pages)] : [] };
  attach(embed, payload, 'image', assetImage('banners', 'dino_roster', userId));
  return payload;
}

/**
 * The slot-cap sentence for a LotLimitError thrown by `buildLot`. `upgradeLot` throws the SAME
 * class to mean "already at max level" — see `maxLevelLine` and §per-menu-error-mapping — so a
 * shared mapping here would tell a player "All lots full" when they meant the other thing.
 *
 * Both ratings are named on purpose. The gate reads `ratingHighWater`, which is monotone,
 * while current stars fall as comfort decays; a player whose live rating has
 * dipped below their best would otherwise read this as the gate having moved under them.
 *
 * Called during a slash preview or after a failed confirmation. A concurrent
 * account deletion can remove the park before this message is formatted.
 */
function lotSlotCapLine(ctx: Ctx, userId: string): string {
  const user = ctx.db.select().from(schema.users)
    .where(eq(schema.users.discordId, userId)).get();
  if (!user) return 'This park is no longer available.';
  const lots = ctx.db.select().from(schema.lots)
    .where(eq(schema.lots.userId, userId)).all().length;
  const head = `All lots full (${lots}/${lotSlots(user.ratingHighWater)})`;
  const next = nextLotSlot(user.ratingHighWater);
  if (!next) return `${head} — every slot is unlocked.`;
  return `${head}. Slot ${next.slot} unlocks at ★${(next.threshold / 100).toFixed(1)}`
    + ` — you're at ★${formatParkRating(liveRating(ctx, userId))} (best ★${formatParkRating(user.ratingHighWater)}).`;
}

/**
 * The already-at-max-level sentence for a LotLimitError thrown by `upgradeLot`. The build
 * handler reads the same class as "slot cap" — see `lotSlotCapLine`.
 *
 * The cap comes from maxLevelFor, the same resolver upgradeLot uses to decide whether to
 * throw, and never from a literal: a paddock caps at 4, gene_lab and food_court at 3,
 * visitor_center and hatchery_lab at 5, so any one number written here would be wrong for
 * most lots. The capacity then follows FROM that number through paddockCapacity rather than
 * being written down beside it, so a change to the paddock cap moves both halves together.
 */
function maxLevelLine(kind: string): string {
  const max = maxLevelFor(kind);
  const def = FACILITIES[kind];
  if (def) return `Already max level (${max}) — the ${def.name} is fully upgraded.`;
  return `Already max level (${max}) — that paddock holds ${paddockCapacity(max)}.`;
}

// The Upgrade menu's stale-anchor wording, minus its "for current prices" tail: an assign
// moves no money, and pointing a player at prices they never asked about reads as a
// different bug. The stem is identical on purpose — it is the same class of failure, an id
// naming a lot that no longer answers for what its label promised.
const STALE_ASSIGN = 'That lot changed — open `/park view` again.';

// The AssignError texts a follow-through clicker reads VERBATIM. Everything else assignDino
// can raise ('You do not own that dino.', 'You do not own that lot.', 'Dinos can only go in
// paddocks.') describes an id that should never have been clickable, and those become
// STALE_ASSIGN.
//
// This Set IS the room re-check. There is no second occupancy read before the call: one
// would answer with the same sentence a layer earlier and could never be watched failing.
// Emptying this Set is what makes the full-paddock and escaped-dino cases go red — see the
// break step in this task.
const PASS_THROUGH = new Set<string>([PADDOCK_FULL, DINO_ESCAPED]);

/**
 * The refusal a follow-through assign control owes for this dino, or null when it may
 * proceed. ONE rule, and it is the one rule nothing else in this feature provides.
 *
 * assignDino relocates a dino perfectly happily, and `park:assign:<uid>:<dinoId>:<lotId>`
 * sits on a PUBLIC hatch reveal that is never repainted. Without this: hatch, click
 * "Assign to #1", later run `/dino assign dino:… lot:3`, scroll up, click the old button —
 * and the dino is silently dragged back to lot 1, with a different decor set, a different
 * level, and a different comfort, income and rating behind it. The router's
 * clickedIdIsOnMessage closes CROSS-message anchoring only and says nothing about this.
 * So the follow-through is a FIRST-HOME control: it gives a brand-new dino its first
 * paddock and refuses thereafter. Moving a dino that already has one is `/dino assign`'s job.
 *
 * A dino this caller does not own, or a junk id, deliberately falls through as `null`:
 * assignDino refuses both and the catch turns them into STALE_ASSIGN. An arm here would
 * produce the identical sentence one layer earlier and could never be watched failing.
 *
 * Synchronous by design: the caller's read and its write must have no suspension point
 * between them, and an async helper here would put an `await` inside that pair.
 */
function assignRefusal(ctx: Ctx, userId: string, dinoId: number): string | null {
  const dino = ctx.db.select().from(schema.dinos)
    .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, userId))).get();
  if (dino && dino.lotId !== null) return `Already assigned to lot #${dino.lotId}.`;
  return null;
}

function housingReceipt(id: number, result: ReturnType<typeof assignDino>) {
  return `🦕 Assigned to lot #${result.lotId} · ${result.paddock} — **#${id} ${escapeMarkdown(result.name)}**.`;
}

/**
 * The one place a follow-through assign control turns a (dinoId, lotId) pair into an
 * assignment, shared by the park:assign button and the park:assignsel menu so the two
 * cannot validate differently.
 *
 * assignDino IS THE AUTHORITY, and the catch below is the whole of this handler's contract
 * with it: PASS_THROUGH decides which of its refusals a player reads as written and which
 * collapse to staleness. First-home eligibility belongs under the assignment writer lock,
 * since another connection can commit between a standalone read and the move.
 */
async function assignFollowThrough(
  ctx: Ctx, i: MessageComponentInteraction, dinoId: number, lotId: number,
): Promise<void> {
  settleEscapes(ctx, i.user.id);
  let result;
  try {
    result = assignDino(ctx, i.user.id, dinoId, lotId, { firstHome: true });
  } catch (e) {
    // DietMismatchError is a SEPARATE class, not an AssignError subclass, so it needs its
    // own arm. It always means a forged id: the mint side never offers an off-diet paddock,
    // and the "Assign anyway" confirm lives on /dino assign alone.
    if (e instanceof DietMismatchError) {
      await i.reply({ content: STALE_ASSIGN, flags: MessageFlags.Ephemeral });
      return;
    }
    if (e instanceof AssignError) {
      await i.reply({
        content: e instanceof AlreadyHousedError || PASS_THROUGH.has(e.message) ? e.message : STALE_ASSIGN,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    throw e;
  }
  await i.reply({ content: housingReceipt(dinoId, result), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

// Read ownership, lot count, grants and the reset key in one SQLite snapshot.
// The transaction ends before we contact Discord.
function lotSnapshot(ctx: Ctx, owner: string, opening?: { issuedAt: number; name: string }) {
  return ctx.db.transaction(() => {
    let user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, owner)).get();
    // Old slash deliveries must not reopen a deleted park. Menus never open one.
    if (!user && opening) {
      // recordParkRemoval stores the Discord time in lastLifecycleAt. The
      // shared order cutoff also includes when the removal acquired the writer.
      const clock = ctx.db.select().from(schema.foodOrderClock).where(eq(schema.foodOrderClock.id, 1)).get();
      if (!clock || !Number.isSafeInteger(opening.issuedAt) ||
          opening.issuedAt <= Math.max(clock.lastLifecycleAt ?? -1, clock.expiredEggAt ?? -1)) return;
      user = getOrCreateUser(ctx, owner, opening.name);
    }
    if (!user) return;
    const lots = ctx.db.select().from(schema.lots).where(eq(schema.lots.userId, owner)).all();
    return { user, lots, key: parkControlKey(ctx, owner)! };
  }, { behavior: opening ? 'immediate' : 'deferred' });
}

function landmarkCard(snapshot: NonNullable<ReturnType<typeof lotSnapshot>>) {
  const { user, key } = snapshot;
  return landmarkPayload(user, landmarkFor(user.landmarkTier), landmarkFor(user.landmarkTier + 1), key);
}

function buildPreview(user: User, key: string, kind: string, count: number) {
  const def = PADDOCKS[kind] ?? FACILITIES[kind];
  const price = user.starterPaddock === kind ? 0 : def.buildCost;
  const warning = finalSlotAlternative(user, count, kind);
  const question = `Build **${def.name}** for **${price.toLocaleString('en-US')}** cash?`
    + (warning ? `\nThis is your **final slot**. If you build this instead, your free **${PADDOCKS[warning].name}** will no longer fit.` : '');
  const id = (target: string, cost: number) => `park:construct:${user.discordId}:${target}:${count}:${cost}:${key}`;
  const card = confirmPayload(user, question, id(kind, price) + (warning ? `:${PADDOCKS[warning].diet}` : ''),
    `park:buildno:${user.discordId}`, `Build ${def.name}`);
  if (warning) {
    card.components[0].components[0].setStyle(ButtonStyle.Danger);
    card.components[0].addComponents(new ButtonBuilder().setCustomId(id(warning, 0))
      .setLabel(`Claim free ${PADDOCKS[warning].name}`).setStyle(ButtonStyle.Success));
  }
  return card;
}

function upgradePreview(user: User, key: string, lot: Lot) {
  const price = upgradeCostFor(lot.kind, lot.level);
  return confirmPayload(user,
    `Upgrade **${lot.name}** (lot #${lot.id}) to level ${lot.level + 1} for **${price.toLocaleString('en-US')}** cash?`,
    `park:upgyes:${user.discordId}:${lot.id}:${lot.level}:${price}:${key}`,
    `park:upgno:${user.discordId}`, `Upgrade to lvl ${lot.level + 1}`);
}

export const parkModule: ModuleManifest = {
  name: 'park',
  commands: [
    {
      data: new SlashCommandBuilder().setName('park').setDescription('Your park')
        .addSubcommand((s) => s.setName('view').setDescription('Privately manage your park or visit a shared showcase')
          .addUserOption((o) => o.setName('user').setDescription('View another player\'s park').setRequired(false)))
        .addSubcommand(s => s.setName('showcase').setDescription('Post your shared park showcase publicly in this channel'))
        .addSubcommand(s => s.setName('tour').setDescription('Browse parks or choose whether to share yours in this server')
          .addStringOption(o => o.setName('action').setDescription('Browse, share your park here, or stop sharing').addChoices(
            { name: 'Browse parks', value: 'browse' }, { name: 'Share my park here', value: 'share' },
            { name: 'Stop sharing here', value: 'unshare' }, { name: 'Stop sharing in all servers', value: 'unshare_all' },
          )))
        .addSubcommand((s) => s.setName('rename').setDescription('Rename your park')
          .addStringOption((o) => o.setName('name').setDescription('New name').setRequired(true).setMaxLength(60)))
        .addSubcommand((s) => s.setName('alerts').setDescription('Turn proactive park alerts on or off')
          .addStringOption((o) => o.setName('state').setDescription('On or off').setRequired(true)
            .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' })))
        .addSubcommand((s) => s.setName('claim-paddock').setDescription('Claim your saved first-hatch paddock in an open lot'))
        .addSubcommand((s) => s.setName('landmark').setDescription('Your park landmark — the prestige ladder'))
        .addSubcommand((s) => s.setName('motto').setDescription('The line visitors see on your park card')
          .addStringOption((o) => o.setName('text').setDescription('Up to 80 characters — leave blank to clear').setRequired(false).setMaxLength(80)))
        .addSubcommand((s) => s.setName('feature').setDescription('Feature one dino on your park card')
          .addIntegerOption((o) => o.setName('dino').setDescription('Dino — type to search; leave blank to clear').setRequired(false).setAutocomplete(true))),
      async execute(ctx, i) {
        if (i.options.getSubcommand() === 'showcase') {
          await postShowcase(ctx, i);
          return;
        }
        if (i.options.getSubcommand() === 'tour') {
          const action = i.options.getString('action') ?? 'browse';
          if (action === 'unshare_all') {
            ctx.db.delete(schema.parkTourShares).where(eq(schema.parkTourShares.userId, i.user.id)).run();
            await i.reply({ content: 'Your park is off every server’s tour.', flags: MessageFlags.Ephemeral });
            return;
          }
          if (!i.guildId) { await i.reply({ content: 'Open /park tour in a server.', flags: MessageFlags.Ephemeral }); return; }
          if (action === 'browse') {
            const first = nextInRing(ctx, i.guildId);
            if (first) await openShowcase(ctx, i, first, true);
            else await i.reply({ content: 'No rated parks are shared here yet. Choose “Share my park here” in /park tour to add yours.', flags: MessageFlags.Ephemeral });
            return;
          }
          const park = ctx.db.select({ rating: schema.users.parkRating }).from(schema.users)
            .where(eq(schema.users.discordId, i.user.id)).get();
          if (!park) { await i.reply({ content: 'Open your own park with /park view first.', flags: MessageFlags.Ephemeral }); return; }
          if (action !== 'share' && action !== 'unshare') { await i.reply({ content: 'Choose an action in /park tour.', flags: MessageFlags.Ephemeral }); return; }
          setTourSharing(ctx, i.guildId, i.user.id, action === 'share' ? i.id : null);
          const message = action === 'unshare' ? 'Your park is closed to visits in this server.'
            : park.rating > 0 ? 'Your showcase is open for visits and on this server’s tour.' : 'Your showcase is open for visits here. It will join the tour once your park has a rating.';
          const hint = action === 'share' ? ' Use /park showcase to post it publicly in this channel. Leaving closes visits here. Share again if you rejoin.' : '';
          await i.reply({ content: message + hint, flags: MessageFlags.Ephemeral });
          return;
        }
        const targetUser = i.options.getSubcommand() === 'view' ? i.options.getUser('user') : null;
        if (targetUser && targetUser.id !== i.user.id) {
          await openShowcase(ctx, i, targetUser.id);
          return;
        }
        if (i.options.getSubcommand() === 'landmark') {
          const snapshot = lotSnapshot(ctx, i.user.id, { issuedAt: i.createdTimestamp, name: i.user.displayName });
          await i.reply(snapshot ? { ...landmarkCard(snapshot), flags: MessageFlags.Ephemeral }
            : { content: 'That request expired. Reopen `/park landmark`.', flags: MessageFlags.Ephemeral });
          return;
        }
        const user = getOrCreateUser(ctx, i.user.id, i.user.displayName);
        // A real switch, not a chain of equality checks with the view path as the
        // fallthrough: /park previously reported success for any subcommand nobody had
        // implemented, because the last branch WAS the dashboard.
        switch (i.options.getSubcommand()) {
          case 'claim-paddock': {
            const kind = user.starterPaddock;
            if (!kind || kind === 'awaiting_hatch') {
              await i.reply({ content: 'You have no saved first-hatch paddock to claim.', flags: MessageFlags.Ephemeral });
              return;
            }
            try {
              const lot = buildLot(ctx, i.user.id, kind, { requireFree: true });
              await i.reply({ content: `Your free **${lot.name}** is ready in lot #${lot.id}.`,
                components: [buildDinoRow(i.user.id, lot.id)], flags: MessageFlags.Ephemeral });
            } catch (e) {
              if (e instanceof LotLimitError) await i.reply({ flags: MessageFlags.Ephemeral,
                content: nextLotSlot(user.ratingHighWater) ? `Your free paddock is saved. ${lotSlotCapLine(ctx, i.user.id)}`
                  : 'Your free paddock cannot fit. All lots are full and there are no further slots to unlock.' });
              else if (e instanceof BuildQuoteError) await i.reply({ content: 'This free paddock has already been claimed.', flags: MessageFlags.Ephemeral });
              else throw e;
            }
            return;
          }
          case 'rename': {
            // Defanged before it is stored, the same way setMotto/renameDino are: parkName
            // reaches the private landmark embed description (`/park landmark`), where
            // `[text](url)` renders as a masked link. Storing the defanged value once is
            // what keeps this reply and every later read (dashboard title, landmark
            // description) in agreement — nothing downstream re-defangs.
            const name = defangLinks(i.options.getString('name', true));
            ctx.db.update(schema.users).set({ parkName: name })
              .where(eq(schema.users.discordId, i.user.id)).run();
            await i.reply({ flags: MessageFlags.Ephemeral, content: `Park renamed to **${name}**.` });
            return;
          }
          case 'alerts': {
            const on = i.options.getString('state', true) === 'on';
            ctx.db.update(schema.users).set({ alertsEnabled: on })
              .where(eq(schema.users.discordId, i.user.id)).run();
            await i.reply({
              content: on
                ? '🔔 Park alerts are **on** — you will get a DM before a dino escapes, when your park hits its income cap, and before the season ends.'
                : '🔕 Park alerts are **off**. Season reminders are muted too. Egg, breeding, and expedition notifications are unaffected. Turn them back on with `/park alerts state:on`.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          case 'motto': {
            try {
              const saved = setMotto(ctx, i.user.id, i.options.getString('text'));
              await i.reply({ flags: MessageFlags.Ephemeral, content: saved ? `📣 Motto set to **${saved}**.` : '📣 Motto cleared.' });
            } catch (e) {
              if (e instanceof ShowcaseError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
              else throw e;
            }
            return;
          }
          case 'feature': {
            try {
              const species = setFeaturedDino(ctx, i.user.id, i.options.getInteger('dino'));
              await i.reply({
                flags: MessageFlags.Ephemeral,
                content: species
                  ? `🦖 Featured **${species.name}** on your park card.`
                  : '🦖 Featured dino cleared.',
              });
            } catch (e) {
              if (e instanceof ShowcaseError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
              else throw e;
            }
            return;
          }
          case 'view':
            break;
          default:
            await i.reply({ content: 'Unknown /park subcommand.', flags: MessageFlags.Ephemeral });
            return;
        }
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        settleEscapes(ctx, i.user.id);
        const lots = ctx.db.select().from(schema.lots).where(eq(schema.lots.userId, i.user.id)).all();
        const dinos = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, i.user.id)).all();
        const escapedCount = dinos.filter((d) => d.escapedAt !== null).length;
        const { clockDinos } = toClockDinos(ctx, i.user.id);
        const nowMs = ctx.now();
        const pending = pendingIncome(ctx, i.user.id);
        const capped = pending > 0 && ctx.now() >= incomeCapAt(user, lots);
        // needsAttentionCount (service.ts) is the single shared definition — DISTINCT dinos,
        // not distinct problems: at-risk and mismatch are independent predicates over the
        // same non-escaped dinos, so one dino can trip both (an off-diet paddock is
        // paddockFit 0.5, which is exactly what drives comfort down and pulls escapeAt into
        // the warning window — mismatched dinos are disproportionately the at-risk ones).
        // Summing three separate counts here would double-count that dino, which could
        // render more "need attention" than the park actually holds. renderTab's Park tab
        // uses the same count as the initial dashboard. The Animals tab's itemised breakdown is unaffected by any of this — it
        // lists issues, not dinos, so summing there is correct.
        //
        // bumpLegacyBest stays on this path even though its result is no longer displayed
        // here: the Park tab is the first thing every /park view renders, so the legacy
        // high-water still latches on every view. The Legacy display itself moves to the
        // Prestige tab.
        bumpLegacyBest(ctx, i.user.id);
        const attention = escapedCount + needsAttentionCount(clockDinos, nowMs);
        const base = dashboardPayload({ ...user, parkRating: ratingAt(lots, clockDinos, nowMs) }, pending, {
          attention, capped, now: nowMs, motto: user.motto, dinoCount: dinos.length,
          hub: ctx.config.modules.hub,
        });
        await i.editReply(await withOwnerMap(ctx, i.user.id, base));
      },
      async autocomplete(ctx, i) {
        // /park's only autocompleting option, on `feature`. Provider contract: i.respond
        // only, never getOrCreateUser (no row creation on a keystroke), read-only.
        const dinos = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, i.user.id)).all();
        if (!dinos.length) { await respondRanked(i, [emptyRow('No dinos — hatch an egg first', 0)]); return; }
        const q = String(i.options.getFocused());
        const now = ctx.now();
        await respondRanked(i, dinos
          .map((d) => ({ d, species: getSpecies(d.speciesId) }))
          .filter(({ d, species }) => matches(q, d.id, species.name, species.rarity))
          // Every owned dino is valid: featuring neither consumes nor moves one, so an
          // escaped or unassigned dino is a fine target — the /dino rename reasoning.
          .map(({ d, species }) => ({ value: d.id, label: dinoLabel(d, species, now), valid: true })));
      },
    },
    {
      data: new SlashCommandBuilder().setName('build').setDescription('Build on an empty lot')
        .addStringOption((o) => o.setName('kind').setDescription('What to build').setRequired(true)
          .addChoices(...kindChoices)),
      async execute(ctx, i) {
        const snapshot = lotSnapshot(ctx, i.user.id, { issuedAt: i.createdTimestamp, name: i.user.displayName });
        if (!snapshot) {
          await i.reply({ content: 'That request expired. Run `/build` again for a new preview.', flags: MessageFlags.Ephemeral });
          return;
        }
        const { user, lots, key } = snapshot;
        const kind = i.options.getString('kind', true);
        const flags = MessageFlags.Ephemeral as const;
        if (!Object.hasOwn(PADDOCKS, kind) && !Object.hasOwn(FACILITIES, kind)) {
          await i.reply({ content: 'Choose a current building with `/build`.', flags });
          return;
        }
        const def = PADDOCKS[kind] ?? FACILITIES[kind];
        if (FACILITIES[kind] && lots.some(lot => lot.kind === kind)) {
          await i.reply({ content: `You already have a ${def.name} — upgrade it instead.`, flags });
        } else if (lots.length >= lotSlots(user.ratingHighWater)) {
          await i.reply(replacementMenu(ctx, user.discordId, kind) ?? { content: lotSlotCapLine(ctx, user.discordId), flags });
        } else if (user.starterPaddock !== kind && user.cash < def.buildCost && !finalSlotAlternative(user, lots.length, kind)) {
          const shortage = new InsufficientFundsError('cash', def.buildCost, user.cash);
          await i.reply({ content: `Not enough cash — the ${def.name} ${shortfallLine(shortage)}.`, flags });
        } else {
          await i.reply({ ...buildPreview(user, key, kind, lots.length), flags });
        }
      },
    },
    {
      data: new SlashCommandBuilder().setName('upgrade').setDescription('Upgrade a lot')
        .addIntegerOption((o) => o.setName('lot').setDescription('Lot — type to search').setRequired(true).setAutocomplete(true)),
      async execute(ctx, i) {
        const snapshot = lotSnapshot(ctx, i.user.id, { issuedAt: i.createdTimestamp, name: i.user.displayName });
        if (!snapshot) {
          await i.reply({ content: 'That request expired. Run `/upgrade` again for a new preview.', flags: MessageFlags.Ephemeral });
          return;
        }
        const { user, lots, key } = snapshot;
        const lotId = i.options.getInteger('lot', true);
        const lot = lots.find(l => l.id === lotId);
        const flags = MessageFlags.Ephemeral as const;
        if (!lot) {
          await i.reply({ content: 'No such lot.', flags });
        } else if (lot.level >= maxLevelFor(lot.kind)) {
          await i.reply({ content: maxLevelLine(lot.kind), flags });
        } else {
          const price = upgradeCostFor(lot.kind, lot.level);
          if (user.cash < price) {
            const shortage = new InsufficientFundsError('cash', price, user.cash);
            await i.reply({ content: `Not enough cash — that upgrade ${shortfallLine(shortage)}.`, flags });
          } else {
            await i.reply({ ...upgradePreview(user, key, lot), flags });
          }
        }
      },
      async autocomplete(ctx, i) {
        const lots = ctx.db.select().from(schema.lots).where(eq(schema.lots.userId, i.user.id)).all();
        if (!lots.length) { await respondRanked(i, [emptyRow('No lots — /build one first', 0)]); return; }
        const q = String(i.options.getFocused());
        await respondRanked(i, lots
          .filter((l) => matches(q, l.id, l.name))
          .map((l) => {
            const maxLevel = maxLevelFor(l.kind);
            const valid = l.level < maxLevel;
            const price = valid ? ` — ${upgradeCostFor(l.kind, l.level).toLocaleString('en-US')} cash` : '';
            return { value: l.id, valid, label: `🏗️ #${l.id} ${l.name} (lvl ${l.level})${valid ? price : ' — MAX LEVEL'}` };
          }));
      },
    },
    {
      data: new SlashCommandBuilder().setName('dino').setDescription('Manage your dinos')
        .addSubcommand((s) => s.setName('list').setDescription('List your dinos'))
        .addSubcommand((s) => s.setName('assign').setDescription('Assign a dino to a paddock')
          .addIntegerOption((o) => o.setName('dino').setDescription('Dino — type to search').setRequired(true).setAutocomplete(true))
          .addIntegerOption((o) => o.setName('lot').setDescription('Paddock — type to search').setRequired(true).setAutocomplete(true)))
        .addSubcommand((s) => s.setName('unassign').setDescription('Remove a dino from its paddock')
          .addIntegerOption((o) => o.setName('dino').setDescription('Dino — type to search').setRequired(true).setAutocomplete(true)))
        .addSubcommand((s) => s.setName('rename').setDescription('Give a dino a nickname')
          .addIntegerOption((o) => o.setName('dino').setDescription('Dino — type to search').setRequired(true).setAutocomplete(true))
          .addStringOption((o) => o.setName('nickname').setDescription('New nickname — leave blank to clear it').setRequired(false).setMaxLength(32))),
      async execute(ctx, i) {
        getOrCreateUser(ctx, i.user.id, i.user.displayName);
        settleEscapes(ctx, i.user.id);
        const sub = i.options.getSubcommand();
        try {
          if (sub === 'list') {
            await i.reply({ ...dinoListPayload(ctx, i.user.id, 1), flags: MessageFlags.Ephemeral });
          } else if (sub === 'assign') {
            const dinoId = i.options.getInteger('dino', true);
            const lotId = i.options.getInteger('lot', true);
            const result = requestAssignment(ctx, i.user.id, dinoId, lotId);
            if (result.assigned) {
              await i.reply({ content: housingReceipt(dinoId, result), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
            } else {
              const card = `park:house:${i.user.id}:${dinoId}:${result.token}`;
              const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder().setCustomId(`${card}:yes`).setLabel('Assign anyway').setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId(`${card}:no`).setLabel('Cancel').setStyle(ButtonStyle.Secondary));
              const content = `⚠️ Move **#${dinoId} ${escapeMarkdown(result.name)}** to lot #${lotId} · ${result.paddock}?\n`
                + `This ${result.diet} would have half its usual comfort, earn less and escape sooner. Expires in 10 minutes.`;
              await i.reply({ content, components: [row], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
            }
          } else if (sub === 'rename') {
            const nickname = i.options.getString('nickname');
            renameDino(ctx, i.user.id, i.options.getInteger('dino', true), nickname);
            const cleared = !nickname || !nickname.trim();
            // renameDino defangs what it stores but returns void, so the echo re-defangs
            // the trimmed input rather than trusting the raw nickname — this nickname
            // reaches public battle embeds, where `[text](url)` renders as a masked link.
            await i.reply({ flags: MessageFlags.Ephemeral, content: cleared ? '🦕 Nickname cleared.' : `🦕 Renamed to **${defangLinks(nickname!.trim())}**.` });
          } else {
            const id = i.options.getInteger('dino', true);
            const name = unassignDino(ctx, i.user.id, id);
            await i.reply({ content: `🦕 Unassigned **#${id} ${escapeMarkdown(name)}**. Hunger pauses in storage until this dinosaur is housed again.`,
              flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
          }
        } catch (e) { if (e instanceof AssignError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral }); else throw e; }
      },
      async autocomplete(ctx, i) {
        const focused = i.options.getFocused(true);
        const q = String(focused.value);
        const now = ctx.now();
        if (focused.name === 'dino') {
          const sub = i.options.getSubcommand();
          const dinos = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, i.user.id)).all();
          if (!dinos.length) { await respondRanked(i, [emptyRow('No dinos — hatch an egg first', 0)]); return; }
          await respondRanked(i, dinos
            .map((d) => ({ d, species: getSpecies(d.speciesId) }))
            .filter(({ d, species }) => matches(q, d.id, species.name, species.rarity))
            .map(({ d, species }) => ({
              value: d.id, label: dinoLabel(d, species, now),
              // renameDino has no lot/escape restriction (ownership + length only), so an
              // escaped or unassigned dino is a fully valid rename target, unlike assign.
              valid: sub === 'unassign' ? d.lotId !== null : sub === 'rename' ? true : d.escapedAt === null,
            })));
          return;
        }
        // focused.name === 'lot' (assign target) — paddocks only, FULL tagged
        const paddocks = ctx.db.select().from(schema.lots).where(eq(schema.lots.userId, i.user.id)).all()
          .filter((l) => l.type === 'paddock');
        if (!paddocks.length) { await respondRanked(i, [emptyRow('No paddocks — /build one first', 0)]); return; }
        const occupants = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, i.user.id)).all();
        await respondRanked(i, paddocks
          .filter((l) => matches(q, l.id, l.name))
          .map((l) => {
            const occ = occupants.filter((d) => d.lotId === l.id).length;
            const cap = paddockCapacity(l.level);
            const valid = occ < cap;
            return { value: l.id, valid, label: `🏗️ #${l.id} ${l.name} (lvl ${l.level}, ${occ}/${cap})${valid ? '' : ' — FULL'}` };
          }));
      },
    },
    {
      data: new SlashCommandBuilder().setName('decorate').setDescription('Add decor to a paddock')
        .addIntegerOption((o) => o.setName('lot').setDescription('Paddock — type to search').setRequired(true).setAutocomplete(true))
        .addStringOption((o) => o.setName('item').setDescription('Decoration — type to search').setRequired(true).setAutocomplete(true)),
      async execute(ctx, i) {
        getOrCreateUser(ctx, i.user.id, i.user.displayName);
        // Hoisted so the InsufficientFundsError arm can name the decoration, same rule as
        // /build's `kind`. decorateLot throws AssignError('Unknown decoration.') for a kind
        // absent from DECOR and that arm is checked first, so `item` is a real key here.
        const item = i.options.getString('item', true);
        try {
          decorateLot(ctx, i.user.id, i.options.getInteger('lot', true), item);
          await i.reply({ content: `🌴 Decoration added. Up to ${RATING_DECOR_LIMIT} kinds per paddock count toward the park score.` });
        } catch (e) {
          if (e instanceof AssignError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
          else if (e instanceof InsufficientFundsError) await i.reply({
            content: `Not enough cash — the ${DECOR[item].name} ${shortfallLine(e)}.`,
            flags: MessageFlags.Ephemeral,
          });
          else throw e;
        }
      },
      async autocomplete(ctx, i) {
        const focused = i.options.getFocused(true);
        if (focused.name === 'item') {
          const id = Number(i.options.get('lot')?.value);
          const lot = Number.isSafeInteger(id) ? ctx.db.select({ decor: schema.lots.decor }).from(schema.lots)
            .where(and(eq(schema.lots.userId, i.user.id), eq(schema.lots.id, id), eq(schema.lots.type, 'paddock'))).get() : undefined;
          const owned = new Set(lot?.decor);
          const capped = lot && ratedDecorCount(lot.decor) === RATING_DECOR_LIMIT;
          await respondRanked(i, Object.values(DECOR)
            .filter((d) => matches(String(focused.value), d.name, d.kind, ...d.biomeTags))
            .map((d) => {
              const duplicate = owned.has(d.kind);
              const limit = capped ? 'no extra decor rating' : `first ${RATING_DECOR_LIMIT} kinds count`;
              const terms = duplicate ? 'already here · no charge' : `${d.cost} cash · ${limit}`;
              return { value: d.kind, valid: !duplicate, label: `${d.name} — ${d.biomeTags.join('/')} — ${terms}` };
            }));
          return;
        }
        const paddocks = ctx.db.select().from(schema.lots).where(eq(schema.lots.userId, i.user.id)).all()
          .filter((l) => l.type === 'paddock');
        if (!paddocks.length) { await respondRanked(i, [emptyRow('No paddocks — /build one first', 0)]); return; }
        const q = String(focused.value);
        await respondRanked(i, paddocks
          .filter((l) => matches(q, l.id, l.name))
          .map((l) => ({ value: l.id, valid: true, label: `🏗️ #${l.id} ${l.name} (lvl ${l.level})` })));
      },
    },
  ],
  selects: [
    {
      prefix: 'park',
      async execute(ctx, i) {
        if (retiredDashboardControl(i)) {
          await i.reply({ content: 'Open /park view for a fresh private dashboard.', flags: MessageFlags.Ephemeral });
          return;
        }
        const [, action, uid] = i.customId.split(':');
        if (i.user.id !== uid) {
          await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral });
          return;
        }
        // The router proves BOTH halves centrally before this handler is ever reached:
        // clickedIdIsOnMessage that the bot minted this menu on this message, then
        // submittedValuesAreOnMessage that every submitted value was one the bot offered
        // on it (src/core/router.ts). This copy is defence in depth for the callers that
        // invoke execute() directly and so never pass through the router at all —
        // scripts/test-live.ts's select() helper and every direct-dispatch test.
        if (!submittedValuesAreOnMessage(i)) { await i.deferUpdate(); return; }
        const value = i.values[0]!;
        const snapshot = lotSnapshot(ctx, i.user.id);
        if (!snapshot) {
          await i.reply({ content: 'This park is no longer available.', flags: MessageFlags.Ephemeral });
          return;
        }
        const { user, lots, key } = snapshot;
        if (action === 'build') {
          // Defence in depth over Task 0a, which is what actually closed this: the tables
          // are null-prototype now and buildLot owns an Object.hasOwn check of its own.
          // This copy earns its place because nearly every fakeButton site, and every
          // case in scripts/test-live.ts, calls execute directly rather than through
          // routeInteraction, so a handler-level check is what those paths exercise.
          if (!Object.hasOwn(PADDOCKS, value) && !Object.hasOwn(FACILITIES, value)) {
            await i.deferUpdate();
            return;
          }
          await i.update(buildPreview(user, key, value, lots.length));
          return;
        }
        if (action === 'upgrade') {
          const [lotStr, levelStr] = value.split(':');
          const lotId = Number(lotStr); const expected = Number(levelStr);
          if (!Number.isInteger(lotId) || !Number.isInteger(expected)) { await i.deferUpdate(); return; }
          const lot = lots.find(l => l.id === lotId);
          if (!lot || lot.level !== expected) {
            await i.reply({
              content: 'That lot changed — open `/park view` again for current prices.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          await i.update(upgradePreview(user, key, lot));
          return;
        }
        if (action === 'builddinosel') {
          // The MIRROR of assignsel directly above: there the dino is fixed in the id and a
          // value is a lot; here the LOT is fixed in the id and a value is a DINO. Swapping
          // the two arguments below compiles cleanly and silently assigns the wrong pair, so
          // read them once more before you move on.
          //
          // Re-split rather than widening the shared destructure at the top of this handler:
          // the lot id sits at index 3, where the build and upgrade menus carry nothing, and
          // every other branch here is untouched by this addition.
          //
          // No integer guard, and no second copy of the validation: assignFollowThrough owns
          // the first-home rule, the lot-identity check and the write, exactly as it does for
          // park:assign and park:assignsel — one write path, so the button and both menus
          // cannot validate differently. It replies ephemerally rather than updating: this
          // chooser is already an ephemeral of its own, and the shared path must stay safe for
          // the button, which can sit on a public message.
          await assignFollowThrough(ctx, i, Number(value), Number(i.customId.split(':')[3]));
          return;
        }
        if (action === 'assignsel') {
          // The router proved both halves centrally (clickedIdIsOnMessage, then
          // submittedValuesAreOnMessage), and the owner check at the top of this handler
          // proved the clicker. What is left is DOMAIN validity, which no guard can give
          // us: the first-home rule, and whether that lot is still a diet-matching paddock
          // with room. Both live in assignFollowThrough, which park:assign shares — the
          // two paths cannot answer the same question differently.
          await assignFollowThrough(ctx, i, Number(i.customId.split(':')[3]), Number(value));
          return;
        }
        await i.deferUpdate();
      },
    },
    replacementSelect,
  ],
  components: [
    {
      prefix: 'park',
      async execute(ctx, i, prepareAction) {
        if (retiredDashboardControl(i)) {
          const command = i.customId.startsWith('park:landmark:') ? '/park landmark' : '/park view';
          await i.reply({ content: `Open ${command} for a fresh private dashboard.`, flags: MessageFlags.Ephemeral });
          return;
        }
        if (i.customId === 'park:collect') {
          // This customId carries no owner segment by design — a viewer clicking it on
          // someone else's park card collects their OWN income, not the card owner's —
          // so there is no id to owner-check, and unlike every other component handler
          // this one never called getOrCreateUser either. A clicker who has never run
          // any command holds no users row at all, and collectIncome's toClockDinos
          // assumed one existed, crashing with a TypeError instead of replying.
          // getOrCreateUser mints the row first, same as mythic:confirm, so a
          // first-time clicker collects a clean $0 rather than crashing.
          getOrCreateUser(ctx, i.user.id, i.user.displayName);
          settleEscapes(ctx, i.user.id);
          const { amount } = collectIncome(ctx, i.user.id);
          await i.reply(collectPayload(amount, i.user.id));
          return;
        }
        const parts = i.customId.split(':');
        const [, action, uid, pageStr] = parts;
        // A real switch with a default arm, not a chain of equality checks that falls off
        // the end. An action nobody wrote a branch for — a stale id from an older deploy,
        // or a tab name that was renamed — used to return without acknowledging, and
        // Discord paints "This interaction failed" after 3 seconds. The default answers
        // with deferUpdate for the same reason the router's guard rejection does: a silent
        // ack is correct where a bare return is visibly broken, and a distinct text reply
        // would be an oracle. Any future park action MUST be added as its own case.
        switch (action) {
          case 'assignyes':
          case 'assignno':
          case 'house': {
            if (i.user.id !== uid) { await i.reply({ content: 'Not your assignment.', flags: MessageFlags.Ephemeral }); return; }
            const [, , , rawId, token, answer] = parts;
            // Old confirmations have no durable decision to check. Never edit a public card with a name.
            if (action !== 'house' || !privateSource(i) || parts.length !== 6 || !['yes', 'no'].includes(answer)) {
              await i.reply({ content: STALE_HOUSING, flags: MessageFlags.Ephemeral });
              return;
            }
            let content: string;
            try {
              const result = answerAssignment(ctx, uid, Number(rawId), token, answer === 'yes', prepareAction);
              content = result.moved ? housingReceipt(Number(rawId), result.moved) + ' Wrong habitat — comfort halved.' : result.message;
            } catch (error) {
              if (!(error instanceof AssignError)) throw error;
              await i.reply({ content: error.message, flags: MessageFlags.Ephemeral });
              return;
            }
            try {
              await i.update({ content, components: [], allowedMentions: { parse: [] } });
            } catch {
              const receipt: InteractionReplyOptions = { content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
              if (i.deferred || i.replied) await i.followUp(receipt);
              else await i.reply(receipt);
            }
            return;
          }
          case 'assign': {
            // park:assign:<uid>:<dinoId>:<lotId> — minted where exactly one paddock was
            // eligible. This owner check is a MESSAGE-QUALITY layer, not the write barrier:
            // assignRefusal and assignDino both resolve the dino against the CLICKER, so a
            // bystander is already refused one level down. What it buys is that the
            // bystander is told "not yours" instead of a staleness line that would
            // misdescribe what happened.
            if (i.user.id !== uid) { await i.reply({ content: 'Not your assignment.', flags: MessageFlags.Ephemeral }); return; }
            await assignFollowThrough(ctx, i, Number(parts[3]), Number(parts[4]));
            return;
          }
          case 'assignpick': {
            // park:assignpick:<uid>:<dinoId> — the menu's options are derived HERE, at click
            // time, and never carried in the id: this button may have been minted an hour ago.
            if (i.user.id !== uid) { await i.reply({ content: 'Not your assignment.', flags: MessageFlags.Ephemeral }); return; }
            const pickDinoId = Number(parts[3]);
            settleEscapes(ctx, i.user.id);
            // Same first-home rule the write path applies, checked before the menu opens so
            // an already-housed dino is told so once rather than after a pointless pick.
            const pickRefusal = assignRefusal(ctx, i.user.id, pickDinoId);
            if (pickRefusal !== null) { await i.reply({ content: pickRefusal, flags: MessageFlags.Ephemeral }); return; }
            const eligible = eligiblePaddocks(ctx, i.user.id, pickDinoId);
            // NEVER fall through to assignSelectRow with an empty list: a zero-option select
            // is rejected outright, which would turn a legible refusal into the router's
            // generic failure line. This also covers a forged or junk dinoId, which
            // eligiblePaddocks answers with [].
            if (eligible.length === 0) { await i.reply({ content: STALE_ASSIGN, flags: MessageFlags.Ephemeral }); return; }
            // Ephemeral, never i.update: this button can sit on a PUBLIC hatch reveal, and
            // rewriting somebody's reveal card into a private chooser is the wrong trade.
            await i.reply({
              content: 'Which paddock?',
              components: [assignSelectRow(i.user.id, pickDinoId, eligible)],
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          case 'dinos': {
            if (i.user.id !== uid) { await i.reply({ content: 'Not your list.', flags: MessageFlags.Ephemeral }); return; }
            settleEscapes(ctx, i.user.id);
            await i.update({ ...dinoListPayload(ctx, i.user.id, Number(pageStr)), attachments: [] });
            return;
          }
          case 'tour': {
            if (!i.guildId || uid !== i.guildId || parts.length !== 4) {
              await i.reply({ content: 'Open /park tour in this server for current parks.', flags: MessageFlags.Ephemeral });
              return;
            }
            const next = nextInRing(ctx, i.guildId, pageStr);
            if (!next) { await i.reply({ content: SHOWCASE_UNAVAILABLE, flags: MessageFlags.Ephemeral }); return; }
            await openShowcase(ctx, i, next, true);
            return;
          }
          case 'landmark': {
            // A version marker where the old tier lived makes these cards
            // fail closed if the bot rolls back to the previous handler.
            const [, , verb, landmarkUid, version, tierStr, amount, key] = parts;
            if (i.user.id !== landmarkUid) { await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral }); return; }
            const offered = Number(tierStr);
            const price = Number(amount);
            if (verb !== 'buy' || version !== 'v2' || parts.length !== 8 ||
                !Number.isInteger(offered) || offered < 1 || offered > MAX_LANDMARK_TIER || String(offered) !== tierStr ||
                !Number.isSafeInteger(price) || price <= 0 || String(price) !== amount || !/^[\w-]{22}$/.test(key)) {
              await i.reply({ content: 'That landmark button is no longer valid — run `/park landmark` again.', flags: MessageFlags.Ephemeral });
              return;
            }
            const rung = landmarkFor(offered)!;
            const current = landmarkTierOf(ctx, i.user.id);
            // At the top of the ladder there is no next rung at all, so every button is stale
            // in the same way and buyLandmark's LandmarkMaxedError names the reason better than
            // this branch could — only a below-the-top mismatch is answered here.
            if (current < MAX_LANDMARK_TIER && offered !== current + 1) {
              // A genuinely stale button always offers a rung at or below the current tier, but
              // offered > current + 1 is reachable two ways — a forged customId, and an old
              // higher-rung message still live after adminReset zeroed the tier — so the two
              // directions get their own wording rather than one claiming a rung is built when
              // it is actually still ahead of the player.
              await i.reply({
                content: offered <= current
                  ? `Tier ${offered} — the ${rung.name} — is already built. Run \`/park landmark\` again for the rung you can buy now.`
                  : `Tier ${offered} — the ${rung.name} — isn't next: you can buy tier ${current + 1}. Run \`/park landmark\` again.`,
                flags: MessageFlags.Ephemeral,
              });
              return;
            }
            try {
              const def = buyLandmark(ctx, i.user.id, { tier: offered, price, parkKey: key }, prepareAction);
              const content = `🏛️ Built the **${def.name}**.`;
              await deliverReceipt(i, content, async () => {
                const snapshot = lotSnapshot(ctx, i.user.id);
                if (!snapshot || snapshot.key !== key) {
                  await i.reply({ content, flags: MessageFlags.Ephemeral });
                  return;
                }
                await i.update({ ...landmarkCard(snapshot), content });
              });
            } catch (e) {
              if (e instanceof LandmarkMaxedError || e instanceof LandmarkQuoteError) await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
              else if (e instanceof InsufficientFundsError) {
                await i.reply({
                  content: `Not enough cash — the ${rung.name} ${shortfallLine(e)}.`,
                  flags: MessageFlags.Ephemeral,
                });
              } else throw e;
            }
            return;
          }
          case 'tab': {
            if (i.user.id !== uid) {
              await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral });
              return;
            }
            const tab = parts[3];
            // Client-supplied: validated against the real union, never cast. An
            // unrecognised name is absorbed silently rather than falling through to a
            // default screen, which would report success for a tab nobody implemented.
            if (!isParkTab(tab)) { await i.deferUpdate(); return; }
            await renderTab(ctx, i, i.user.id, tab);
            return;
          }
          case 'feedall': {
            // park:feedall:<uid> acts on the alerted user's park — same shape as the
            // alert:feedall handler, not the tour/collect self-serve pattern.
            if (i.user.id !== uid) {
              await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral });
              return;
            }
            await i.deferUpdate();
            const meal = feedFromCard(ctx, i.user.id, parts[3], prepareAction);
            if (!meal) { await i.followUp({ content: EXPIRED_MEALS, flags: MessageFlags.Ephemeral }); return; }
            const { fed, skipped, report } = meal;
            const head = fed.length === 0
              ? (skipped.length > 0 ? '🍖 Nothing could be fed.' : '🍖 Nothing to feed — no housed dinosaur needs a meal.')
              : `🍖 Fed **${fed.length}** ${fed.length === 1 ? 'dino' : 'dinos'}.`;
            // Re-renders the Animals tab beneath the result line rather than collapsing to
            // a bare confirmation: alert:feedall collapses because an alert DM has nothing
            // to return to, but this card is the screen the player is standing on.
            await renderTab(ctx, i, i.user.id, 'animals', report ? `${head}\n\n${report}` : head);
            return;
          }
          case 'goto': {
            // park:goto:<target>:<uid> — four parts, so the owner sits at index 3 (not the
            // outer destructure's `uid`, which caught 'landmark'/'guests' there).
            const [, , target, gotoUid] = parts;
            if (i.user.id !== gotoUid) {
              await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral });
              return;
            }
            // Ephemeral, never i.update: a routed payload mints its own components under a
            // foreign prefix, and those handlers re-render THEIR message with no tab row —
            // so updating in place would strand the player one click from losing navigation.
            if (target === 'landmark') {
              const snapshot = lotSnapshot(ctx, i.user.id);
              await i.reply(snapshot ? { ...landmarkCard(snapshot), flags: MessageFlags.Ephemeral }
                : { content: 'This park is no longer available.', flags: MessageFlags.Ephemeral });
              return;
            }
            const fresh = ctx.db.select().from(schema.users)
              .where(eq(schema.users.discordId, i.user.id)).get()!;
            if (target === 'guests') {
              await i.reply({ ...guestsPayload(ctx, i.user.id), flags: MessageFlags.Ephemeral });
              return;
            }
            if (target === 'roster') {
              // Same ephemeral-reply shape as landmark/guests above — the Animals tab's
              // Full roster button mints this id rather than the pre-existing
              // park:dinos:<uid>:<page> so an i.update here never destroys the tab card's
              // own navigation. settleEscapes first, matching the (still-live)
              // park:dinos:<page> handler below and /dino list's own execute path.
              settleEscapes(ctx, i.user.id);
              await i.reply({ ...dinoListPayload(ctx, i.user.id, 1), flags: MessageFlags.Ephemeral });
              return;
            }
            if (target === 'lots') {
              // The landing for assignRow's third shape, "🏗️ Build a paddock", minted on
              // the hatch reveal when nothing is eligible. Ephemeral exactly like the
              // landmark/guests/roster targets beside it: that button can sit on a PUBLIC
              // reveal card, and an i.update would rewrite somebody's card into a private
              // build screen.
              const ownLots = ctx.db.select().from(schema.lots)
                .where(eq(schema.lots.userId, i.user.id)).all();
              const built = lotsTab(fresh, ownLots);
              // Unlike landmarkPayload/guestsPayload/dinoListPayload, lotsPayload appends a
              // tab row on EVERY call, so this one has to be stripped rather than merely not
              // added. A decision, not an oversight: a tab click on this ephemeral would
              // advance THIS message, handing the player a second, parallel park card beside
              // the one they opened it from. The Build menu it keeps mints park:build:<uid>,
              // whose confirm re-renders this same ephemeral.
              //
              // `as unknown as` because the builder union's toJSON() types disagree about
              // whether custom_id is optional; the walk only reads it.
              built.components = built.components.filter((r) => {
                const row = r.toJSON() as unknown as { components?: Array<{ custom_id?: string }> };
                return !(row.components ?? []).some((c) => c.custom_id?.startsWith(`park:tab:${i.user.id}:`));
              });
              await i.reply({ ...built, flags: MessageFlags.Ephemeral });
              return;
            }
            await i.deferUpdate();
            return;
          }
          case 'tourtab':
          case 'vtab':
          case 'directtab': {
            await i.reply({ content: 'Open /park view user or /park tour for a current shared showcase.', flags: MessageFlags.Ephemeral });
            return;
          }
          case 'builddino': {
            // Current receipts are private. Older public /build messages can still
            // carry this button, so verify the owner and look up the exact lot.
            // This owner check is a MESSAGE-QUALITY layer, not the write barrier, and must
            // not be described as one: assignableDinosFor scopes every read to the CALLER, so
            // a bystander is already refused one line down. What it buys is that they are
            // told whose park it is instead of being told a lot they can see has changed.
            if (i.user.id !== uid) { await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral }); return; }
            settleEscapes(ctx, i.user.id);
            // NO integer guard on the lot segment, for the reason assignRefusal states above:
            // Number('nonsense') is NaN, better-sqlite3 binds NaN as a legal no-match, so the
            // read below lands on its not-found arm and answers STALE_ASSIGN already. A parse
            // branch would be a guard no test could tell apart from that one.
            const pick = assignableDinosFor(ctx, i.user.id, Number(parts[3]));
            if (!pick) { await i.reply({ content: STALE_ASSIGN, flags: MessageFlags.Ephemeral }); return; }
            // Three refusals, three sentences, and none of them may fall through to the menu:
            // Discord REJECTS a select carrying zero options, so an empty candidate list is an
            // error payload, not an empty dropdown.
            if (!pick.hasRoom) { await i.reply({ content: PADDOCK_FULL, flags: MessageFlags.Ephemeral }); return; }
            if (pick.dinos.length === 0) {
              const diet = PADDOCKS[pick.lot.kind].diet;
              // Two causes, two messages — the split feedDino already makes in
              // src/modules/care/service.ts. "Every one you own is housed or escaped" is FALSE
              // for a player who owns none of this diet, and /dino unassign cannot help them;
              // that is the case a brand-new player's first paddock produces.
              await i.reply({
                content: pick.ofDiet.length === 0
                  ? `You own no ${diet} dinos yet — hatch one from \`/eggs\`.`
                  : `No free ${diet} dinos — every ${diet} you own is housed or escaped.`
                    + ' Free one with `/dino unassign`, or hatch another from `/eggs`.',
                flags: MessageFlags.Ephemeral,
              });
              return;
            }
            const pickNow = ctx.now();
            await i.reply({
              content: `Which dino moves into **${pick.lot.name}** (lot #${pick.lot.id})?`,
              components: [buildDinoSelectRow(i.user.id, pick.lot.id, pick.dinos.map((d) => ({
                id: d.id, label: dinoLabel(d, getSpecies(d.speciesId), pickNow),
              })))],
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          case 'buildno':
          case 'upgno': {
            if (i.user.id !== uid) {
              await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral });
              return;
            }
            const park = ctx.db.select({ id: schema.users.discordId }).from(schema.users)
              .where(eq(schema.users.discordId, uid)).get();
            if (!park) {
              await i.reply({ content: 'This park is no longer available.', flags: MessageFlags.Ephemeral });
              return;
            }
            await renderTab(ctx, i, i.user.id, 'lots');
            return;
          }
          case 'starteryes':
          case 'buildyes':
            await i.reply({ content: 'Open the Lots tab for a fresh build quote.', flags: MessageFlags.Ephemeral });
            return;
          case 'construct': {
            if (i.user.id !== uid) {
              await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral });
              return;
            }
            const kind = parts[3] ?? '';
            // Re-validated here and not merely at the menu: another open message may still
            // hold a stale confirm button, and the customId is client-supplied regardless.
            if (!Object.hasOwn(PADDOCKS, kind) && !Object.hasOwn(FACILITIES, kind)) {
              await i.reply({
                content: 'That build button is no longer valid — open `/park view` again.',
                flags: MessageFlags.Ephemeral,
              });
              return;
            }
            const count = Number(parts[4]);
            const price = Number(parts[5]);
            if ((parts.length !== 7 && !(parts.length === 8 && ['herbivore', 'carnivore'].includes(parts[7]))) ||
                !/^\d+$/.test(parts[4]) || !/^\d+$/.test(parts[5]) ||
                !Number.isSafeInteger(count) || !Number.isSafeInteger(price) || !/^[\w-]{22}$/.test(parts[6])) {
              await i.reply({ content: 'That build button is no longer valid — open \`/park view\` again to build.', flags: MessageFlags.Ephemeral });
              return;
            }
            try {
              const lot = buildLot(ctx, i.user.id, kind, { prepareAction, quote: { count, price, parkKey: parts[6], warnedDiet: parts[7] } });
              const result = `🏗️ Built **${lot.name}** (lot #${lot.id}).`;
              const assign = lot.type === 'paddock' ? [buildDinoRow(i.user.id, lot.id)] : undefined;
              await deliverReceipt(i, result, async () => {
                await renderTab(ctx, i, i.user.id, 'lots', result);
                if (assign) {
                  await i.followUp({
                    content: `**${lot.name}** (lot #${lot.id}) is empty — put a dino in it.`,
                    components: assign,
                    flags: MessageFlags.Ephemeral,
                  });
                }
              }, assign);
            } catch (e) {
              // Mapped for the BUILD menu specifically: LotLimitError means "slot cap" here
              // and "already max level" in upgradeLot, and UnknownKindError is likewise
              // overloaded. Reusing /upgrade's mapping would tell a player "already max
              // level" when they meant "all lots full".
              if (e instanceof BuildQuoteError) {
                await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
              } else if (e instanceof DuplicateFacilityError) {
                await i.reply({ content: `You already have a ${e.message} — upgrade it instead.`, flags: MessageFlags.Ephemeral });
              } else if (e instanceof LotLimitError) {
                await i.reply({ content: lotSlotCapLine(ctx, i.user.id), flags: MessageFlags.Ephemeral });
              } else if (e instanceof InsufficientFundsError) {
                const def = PADDOCKS[kind] ?? FACILITIES[kind]!;
                await i.reply({
                  content: `Not enough cash — the ${def.name} ${shortfallLine(e)}.`,
                  flags: MessageFlags.Ephemeral,
                });
              } else throw e;
            }
            return;
          }
          case 'upgyes': {
            if (i.user.id !== uid) {
              await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral });
              return;
            }
            // park:upgyes:<uid>:<lotId>:<expectedLevel>:<price>:<parkKey>
            const lotId = Number(parts[3]); const expected = Number(parts[4]);
            if (!Number.isInteger(lotId) || !Number.isInteger(expected)) {
              await i.reply({ content: 'That upgrade button is no longer valid — open `/park view` again.', flags: MessageFlags.Ephemeral });
              return;
            }
            const lot = ctx.db.select().from(schema.lots)
              .where(and(eq(schema.lots.id, lotId), eq(schema.lots.userId, i.user.id))).get();
            if (!lot || lot.level !== expected) {
              await i.reply({
                content: lot
                  ? `That lot is level ${lot.level} now, not ${expected} — open \`/park view\` again for the current price.`
                  : 'No such lot.',
                flags: MessageFlags.Ephemeral,
              });
              return;
            }
            const price = Number(parts[5]);
            if (parts.length !== 7 || !parts[6] || !Number.isSafeInteger(price) || price <= 0 || String(price) !== parts[5]) {
              await i.reply({ content: 'Open the Lots tab for a fresh quote.', flags: MessageFlags.Ephemeral });
              return;
            }
            try {
              const upgraded = upgradeLot(ctx, i.user.id, lotId, expected, { price, parkKey: parts[6] }, prepareAction);
              const result = `⬆️ **${upgraded.name}** is now level ${upgraded.level}.`;
              await deliverReceipt(i, result, () => renderTab(ctx, i, i.user.id, 'lots', result));
            } catch (e) {
              // Mapped for the UPGRADE menu: LotLimitError means "already max level" here,
              // where the build handler reads the same class as "slot cap".
              if (e instanceof BuildQuoteError) {
                await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
              } else if (e instanceof LotLimitError) {
                await i.reply({ content: maxLevelLine(lot.kind), flags: MessageFlags.Ephemeral });
              } else if (e instanceof UnknownKindError) {
                await i.reply({ content: 'No such lot.', flags: MessageFlags.Ephemeral });
              } else if (e instanceof StaleLevelError) {
                // Unreachable while the pre-check above stands, and kept anyway: without
                // it, relaxing that pre-check turns a price change into the router's
                // generic error. e.actual/e.expected save a second read.
                await i.reply({
                  content: `That lot is level ${e.actual} now, not ${e.expected} — open \`/park view\` again for the current price.`,
                  flags: MessageFlags.Ephemeral,
                });
              } else if (e instanceof InsufficientFundsError) {
                await i.reply({
                  content: `Not enough cash — that upgrade ${shortfallLine(e)}.`,
                  flags: MessageFlags.Ephemeral,
                });
              } else throw e;
            }
            return;
          }
          default:
            await i.deferUpdate();
            return;
        }
      },
    },
    {
      prefix: 'alert',
      canUpdatePlayer: () => false,
      async execute(ctx, i, prepareAction) {
        const [, action, uid, park, account, extra] = i.customId.split(':');
        if (!['feedall', 'collect', 'mute', 'bank', 'silence'].includes(action)) {
          await i.deferUpdate();
          return;
        }
        if (i.user.id !== uid) {
          await i.reply({ content: 'That is not your park.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (action !== 'feedall') {
          // Reply beside expired controls. A reset can retire Collect while
          // leaving Mute usable on this very same DM.
          const expired = { content: 'This reminder button expired. Open /park view or use /park alerts state:off.',
            flags: MessageFlags.Ephemeral } as const;
          if (i.guildId !== null || i.context !== InteractionContextType.BotDM || i.component?.disabled
            || (action !== 'bank' && action !== 'silence') || !/^[\w-]{22}$/.test(park)
            || extra !== undefined || (action === 'bank' && account !== undefined)) {
            await i.reply(expired);
            return;
          }
          // Acknowledge before a writer wait. Validate the live owner and
          // park after Discord returns, under the same lock as the change.
          await i.deferUpdate();
          const receipt = ctx.db.transaction(() => {
            const current = parkControlKey(ctx, uid);
            if (!current) return;
            if (action === 'silence') {
              const owner = ctx.db.select({ instance: schema.users.parkInstance }).from(schema.users)
                .where(eq(schema.users.discordId, uid)).get();
              if (!owner || account !== alertAccountKey(uid, owner.instance)) return;
              // A pre-reset opt-out changes only consent in the replacement park.
              if (park === current) prepareAction?.();
              ctx.db.update(schema.users).set({ alertsEnabled: false }).where(eq(schema.users.discordId, uid)).run();
              return '🔕 Park alerts muted. Turn them back on with `/park alerts state:on`.';
            }
            if (park !== current) return;
            // Keep the normal collection clock. Cash can cross a whole unit
            // while progress opens, even on a still-valid older reminder.
            const prepared = prepareAction?.() ?? ctx;
            settleEscapes(prepared, uid);
            const { amount } = collectIncome(prepared, uid);
            return amount > 0
              ? `💰 Collected **${amount.toLocaleString('en-US')}** cash.`
              : 'Nothing to collect yet — give your dinos time to earn.';
          }, { behavior: 'immediate' });
          if (!receipt) await i.followUp(expired);
          else await i.editReply({ content: receipt, embeds: [], components: [], attachments: [] });
          return;
        }
        // Keep channel reminders intact and give the owner a private receipt.
        if (i.guildId) await i.deferReply({ flags: MessageFlags.Ephemeral });
        else await i.deferUpdate();
        const meal = feedFromCard(ctx, uid, park, prepareAction);
        if (!meal) {
          if (i.guildId) await i.editReply({ content: EXPIRED_MEALS });
          else await i.followUp({ content: EXPIRED_MEALS, flags: MessageFlags.Ephemeral });
          return;
        }
        const { fed, skipped, report } = meal;
        const head = fed.length === 0
          ? (skipped.length > 0
              ? '🍖 Nothing could be fed.'
              : '🍖 Nothing to feed — no housed dinosaur needs a meal.')
          : `🍖 Fed **${fed.length}** ${fed.length === 1 ? 'dino' : 'dinos'}.`;
        await i.editReply({
          content: report ? `${head}\n\n${report}` : head,
          embeds: [], components: [], attachments: [],
        });
      },
    },
    replacementButton,
  ],
};

/**
 * The Lots tab's view model, in one place. Both the tab click and park:goto:lots render
 * through it, so the buildable and upgradable filters cannot drift between two call sites —
 * the same reason upgradeCostFor is a single helper.
 *
 * The max-level filter goes through maxLevelFor (src/modules/park/service.ts), the same
 * resolver upgradeLot charges through, and NEVER a local literal: a menu that offers a maxed
 * lot is merely a wasted click, but a menu built off a different cap than the charge is how a
 * label and a price come apart.
 *
 * Takes the rows the caller already read: a tab switch pays for this render's SELECTs as it
 * is, and re-reading here would add two more to every click.
 */
function lotsTab(user: User, lots: Lot[]) {
  const owned = new Set(lots.map((l) => l.kind));
  const full = lots.length >= lotSlots(user.ratingHighWater);
  // Facilities are one per park; paddocks are duplicable — building more of one kind IS
  // the capacity progression. Filtering here keeps the menu honest, but it is NOT the
  // guard: buildLot re-checks both, and a stale menu is rejected there.
  const buildable = full ? [] : [
    ...Object.entries(PADDOCKS).map(([kind, d]) => ({ kind, name: d.name, cost: user.starterPaddock === kind ? 0 : d.buildCost })),
    ...Object.entries(FACILITIES)
      .filter(([kind]) => !owned.has(kind))
      .map(([kind, d]) => ({ kind, name: d.name, cost: d.buildCost })),
  ];
  const upgradable = lots
    .filter((l) => l.level < maxLevelFor(l.kind))
    .map((l) => ({ lotId: l.id, name: l.name, level: l.level, cost: upgradeCostFor(l.kind, l.level) }));
  return lotsPayload(user, lots, lotSlots(user.ratingHighWater), { buildable, upgradable });
}

/**
 * Renders one tab onto the message that was clicked.
 *
 * settleEscapes runs ONCE here rather than in each builder: it is write-bearing, and
 * buildParkSnapshot settles again internally, so a per-builder call would multiply a
 * mutation across a navigation click.
 *
 * The Park tab defers first. renderPark's own RENDER_TIMEOUT_MS is 3000 — Discord's entire
 * initial-response window — and renders serialize process-wide, so rendering before
 * acknowledging loses the interaction to 10062 and shows "This interaction failed".
 * deferUpdate, never deferReply: a tab advances ONE message rather than accumulating one
 * per click, the park:tour reasoning exactly.
 *
 * Every branch sends attachments: [] — a tab switch is a different-banner render, and
 * without it the outgoing tab's uploads survive alongside the incoming one as orphan
 * attachment cards. This is the opposite of the omit-idiom landmarkPayload uses.
 *
 * `content` carries the action result, including build and upgrade receipts. It is sent as
 * `content: content ?? ''` — an explicit empty string when absent, NEVER an omitted key
 * — in every branch's payload object. discord.js's MessagePayload drops an omitted
 * `content` key from the request body entirely, and Discord then leaves the message's
 * EXISTING content unchanged rather than clearing it: an omitted-when-absent version of
 * this parameter left a feed-all result line pinned above every tab the player switched
 * to afterwards, until the next full /park view. `content` is set FIRST in every
 * branch's payload object for the same reason it always was: none of the four tab
 * builders set a `content` key themselves today, so the order is cosmetic right now, but
 * a future builder that does set one must win over a stale caller-supplied value —
 * reordering the spread would silently let this parameter clobber a builder's own
 * content instead.
 *
 */
async function renderTab(
  ctx: Ctx, i: ButtonInteraction, ownerId: string, tab: ParkTab, content?: string,
): Promise<void> {
  const receipt = i.customId.startsWith('park:feedall:');
  if (!receipt) settleEscapes(ctx, ownerId);
  if (tab === 'animals') {
    const render = () => {
      const { user, dinos, clockDinos } = toClockDinos(ctx, ownerId);
      const nowMs = ctx.now();
      const inv = ctx.economy.getFoodInventory(ownerId);
      const foodLine = (Object.entries(inv) as Array<[FoodId, number]>)
        .map(([id, q]) => `${foodEmoji(id)}${FOODS[id].name} ×${q}`).join(' · ') || 'none — /shop food';
      return animalsPayload(user, dinos.length, {
        park: parkControlKey(ctx, ownerId),
        escaped: dinos.filter((d) => d.escapedAt !== null).length,
        atRisk: clockDinos.filter((c) => {
          if (c.escapedAt !== null) return false;
          const e = escapeAt(c);
          return e !== null && e - nowMs <= ESCAPE_WARN_MS;
        }).length,
        mismatch: clockDinos.filter((c) =>
          c.paddock !== null && c.escapedAt === null && c.paddock.diet !== c.species.diet).length,
        foodLine, featured: featuredFor(ctx, user),
      });
    };
    const built = receipt ? mealReceiptView(ctx, ownerId, i.customId.split(':')[3], render)
      : ctx.db.transaction(render);
    const payload = { content: content ?? '', ...built, attachments: [] };
    if (i.deferred) await i.editReply(payload);
    else await i.update(payload);
    return;
  }
  const user = ctx.db.select().from(schema.users)
    .where(eq(schema.users.discordId, ownerId)).get()!;
  const lots = ctx.db.select().from(schema.lots).where(eq(schema.lots.userId, ownerId)).all();
  const dinos = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, ownerId)).all();
  if (tab === 'park') {
    await i.deferUpdate();
    const { clockDinos } = toClockDinos(ctx, ownerId);
    const nowMs = ctx.now();
    const escaped = dinos.filter((d) => d.escapedAt !== null).length;
    const pending = pendingIncome(ctx, ownerId);
    const capped = pending > 0 && ctx.now() >= incomeCapAt(user, lots);
    const base = dashboardPayload({ ...user, parkRating: ratingAt(lots, clockDinos, nowMs) }, pending, {
      attention: escaped + needsAttentionCount(clockDinos, nowMs), capped, now: nowMs,
      motto: user.motto, dinoCount: dinos.length, hub: ctx.config.modules.hub,
    });
    const park = await withOwnerMap(ctx, ownerId, base);
    await i.editReply({ content: content ?? '', ...park, attachments: [] });
    return;
  }
  if (tab === 'lots') {
    const built = lotsTab(user, lots);
    await i.update({ content: content ?? '', ...built, attachments: [] });
    return;
  }
  // prestige — legacyRank (pure), never bumpLegacyBest: the high-water latches on the
  // Park tab, which every /park view renders first, so a navigation click never writes.
  const built = prestigePayload({ ...user, parkRating: liveRating(ctx, ownerId) }, {
    attendance: attendanceOf(ctx, ownerId).attendance,
    earnedTiers: earnedTierCount(ctx, ownerId),
    legacyRank: legacyRank(ctx, ownerId),
    seasonBadges: seasonBadges(ctx, ownerId),
    landmark: landmarkFor(user.landmarkTier),
  });
  await i.update({ content: content ?? '', ...built, attachments: [] });
}
