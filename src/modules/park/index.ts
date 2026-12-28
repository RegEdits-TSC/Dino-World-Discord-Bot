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
import { captureOwnerMap, renderOwnerMap } from './owner-map.js';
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
// The owner gets a stable banner variant on both paid and empty receipts.
function collectPayload(amount: number, userId: string) {
  const embed = new EmbedBuilder().setColor(0x3ba55c)
    .setTitle(`${emojiTag('dw_cash')} Park income`)
    .setDescription(amount > 0
      ? `Collected **${amount.toLocaleString()}** cash.`
      : 'Nothing to collect yet — give your dinos time to earn.');
  const payload: { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] } = { embeds: [embed] };
  attach(embed, payload, 'image', assetImage('banners', 'collect', userId));
  return payload;
}

function dinoListPayload(ctx: Ctx, userId: string, page: number, park: string) {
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
    { embeds: [embed], components: pages > 1 ? [pageRow('park', 'dinos', userId, p, pages, park)] : [] };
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

function stillOwnsPaddock(ctx: Ctx, owner: string, lotId: number): boolean {
  const lot = ctx.db.select({ type: schema.lots.type }).from(schema.lots)
    .where(and(eq(schema.lots.id, lotId), eq(schema.lots.userId, owner))).get();
  return lot?.type === 'paddock';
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
  receipt?: { park: string; prepareAction?: (at: number) => Ctx },
): Promise<void> {
  const assign = () => {
    if (receipt && !stillOwnsPaddock(ctx, i.user.id, lotId)) return;
    settleEscapes(ctx, i.user.id);
    return assignDino(ctx, i.user.id, dinoId, lotId, { firstHome: true, prepareAction: receipt?.prepareAction });
  };
  let result;
  try {
    result = receipt ? withDashboardPark(ctx, i.user.id, receipt.park, assign) : assign();
    if (!result) {
      await i.reply(EXPIRED_DASHBOARD);
      return;
    }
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

const EXPIRED_COLLECT = 'This Collect button expired. Open /park view for your current park.';

const EXPIRED_DASHBOARD = {
  content: 'This dashboard expired. Open /park view again.', flags: MessageFlags.Ephemeral,
} as const;

// Validate before daily hooks and hold the writer through the synchronous
// snapshot or purchase. Discord delivery and map rendering happen after commit.
function withDashboardPark<T>(ctx: Ctx, owner: string, expected: string | undefined, action: (park: string) => T) {
  if (!expected) return;
  return ctx.db.transaction(() => {
    if (parkControlKey(ctx, owner) !== expected) return;
    return action(expected);
  }, { behavior: 'immediate' });
}

// Build the balance, income preview and button from one park snapshot.
// The initial and tab views both wait for Discord before building the card.
function dashboardSnapshot(ctx: Ctx, owner: string, expected: string | undefined, initial: boolean, prepareAction?: () => Ctx) {
  return withDashboardPark(ctx, owner, expected, park => {
    prepareAction?.();
    const now = ctx.now();
    settleEscapes(ctx, owner, now);
    const state = toClockDinos(ctx, owner);
    const { user, clockDinos, lots, dinos } = state;
    const at = { ...ctx, now: () => now };
    const pending = pendingIncome(at, state);
    const escaped = dinos.filter(d => d.escapedAt !== null).length;
    if (initial) bumpLegacyBest(ctx, owner);
    const card = dashboardPayload({ ...user, parkRating: ratingAt(lots, clockDinos, now) }, pending, {
      park, attention: escaped + needsAttentionCount(clockDinos, now),
      capped: pending > 0 && now >= incomeCapAt(user, lots), now,
      motto: user.motto, dinoCount: dinos.length, hub: ctx.config.modules.hub,
    });
    return { card, grounds: captureOwnerMap(at, owner) };
  });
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
    `park:buildno:${user.discordId}:${key}`, `Build ${def.name}`, key);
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
    `park:upgno:${user.discordId}:${key}`, `Upgrade to lvl ${lot.level + 1}`, key);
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
      async execute(ctx, i, prepareAction) {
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
        if (i.options.getSubcommand() === 'view') {
          const key = ctx.db.transaction(() => {
            const existing = parkControlKey(ctx, i.user.id);
            if (!existing) getOrCreateUser(ctx, i.user.id, i.user.displayName);
            const prepared = prepareAction?.();
            // The normal pre-hook tolerates read failures. Creation must
            // establish both progress baselines or roll back starter items.
            if (!existing) prepared?.preparePlayerProgress?.(prepared, i.user.id);
            return existing ?? parkControlKey(ctx, i.user.id);
          }, { behavior: 'immediate' });
          await i.deferReply({ flags: MessageFlags.Ephemeral });
          const base = dashboardSnapshot(ctx, i.user.id, key, true);
          if (!base) { await i.editReply({ content: 'Your park changed. Open /park view again.' }); return; }
          await i.editReply(await renderOwnerMap(base.grounds, base.card));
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
              const { lot, key } = ctx.db.transaction(() => {
                const lot = buildLot(ctx, i.user.id, kind, { requireFree: true });
                return { lot, key: parkControlKey(ctx, i.user.id)! };
              }, { behavior: 'immediate' });
              await i.reply({ content: `Your free **${lot.name}** is ready in lot #${lot.id}.`,
                components: [buildDinoRow(i.user.id, lot.id, key)], flags: MessageFlags.Ephemeral });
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
          default:
            await i.reply({ content: 'Unknown /park subcommand.', flags: MessageFlags.Ephemeral });
            return;
        }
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
            const roster = ctx.db.transaction(() => {
              const key = parkControlKey(ctx, i.user.id);
              return key && dinoListPayload(ctx, i.user.id, 1, key);
            });
            await i.reply(roster ? { ...roster, flags: MessageFlags.Ephemeral } : EXPIRED_DASHBOARD);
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
      async execute(ctx, i, prepareAction) {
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
        if (action === 'build' || action === 'upgrade') {
          const [, , , expected, extra] = i.customId.split(':');
          if (extra !== undefined || i.component?.disabled || i.values.length !== 1) {
            await i.reply(EXPIRED_DASHBOARD);
            return;
          }
          if (action === 'build' && !Object.hasOwn(PADDOCKS, value) && !Object.hasOwn(FACILITIES, value)) {
            await i.deferUpdate();
            return;
          }
          const preview = withDashboardPark(ctx, uid, expected, key => {
            const { user, lots } = lotSnapshot(ctx, uid)!;
            if (action === 'build') {
              prepareAction?.();
              return buildPreview(user, key, value, lots.length);
            }
            const lot = lots.find(l => `${l.id}:${l.level}` === value);
            if (!lot) return null;
            prepareAction?.();
            return upgradePreview(user, key, lot);
          });
          if (preview === undefined) await i.reply(EXPIRED_DASHBOARD);
          else if (preview === null) await i.reply({
            content: 'That lot changed — open `/park view` again for current prices.', flags: MessageFlags.Ephemeral,
          });
          else await i.update(preview);
          return;
        }
        if (action === 'builddinosel') {
          // Here the lot is fixed in the receipt and the player chooses the dinosaur.
          const [, , , lot, park, extra] = i.customId.split(':');
          if (!park || extra !== undefined || !i.message.flags?.has(MessageFlags.Ephemeral)
            || i.component?.disabled || i.values.length !== 1) {
            await i.reply(EXPIRED_DASHBOARD);
            return;
          }
          await assignFollowThrough(ctx, i, Number(value), Number(lot), { park, prepareAction });
          return;
        }
        if (!lotSnapshot(ctx, uid)) {
          await i.reply({ content: 'This park is no longer available.', flags: MessageFlags.Ephemeral });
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
          case 'collect': {
            const key = parts[3];
            if (parts.length !== 4 || uid !== i.user.id || !key || i.component?.disabled
              || !i.message.flags.has(MessageFlags.Ephemeral)) {
              await i.reply({ content: EXPIRED_COLLECT, flags: MessageFlags.Ephemeral });
              return;
            }
            await i.deferReply({ flags: MessageFlags.Ephemeral });
            const result = ctx.db.transaction(() => {
              // Recheck after the acknowledgement. A button can never open a
              // park or collect from an account created since the card was shown.
              if (key !== parkControlKey(ctx, uid)) return;
              const prepared = prepareAction?.() ?? ctx;
              settleEscapes(prepared, uid);
              return collectIncome(prepared, uid);
            }, { behavior: 'immediate' });
            await i.editReply(result ? collectPayload(result.amount, uid) : { content: EXPIRED_COLLECT });
            return;
          }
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
            const page = Number(pageStr);
            const roster = parts.length === 5 && !i.component?.disabled && Number.isSafeInteger(page) && page > 0
              && withDashboardPark(ctx, uid, parts[4], key => {
                prepareAction?.();
                settleEscapes(ctx, uid);
                return dinoListPayload(ctx, uid, page, key);
              });
            if (!roster) await i.reply(EXPIRED_DASHBOARD);
            else await i.update({ ...roster, attachments: [] });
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
            if (!isParkTab(tab)) {
              await i.deferUpdate();
              return;
            }
            if (parts.length !== 5 || i.component?.disabled || parts[4] !== parkControlKey(ctx, uid)) {
              await i.reply(EXPIRED_DASHBOARD);
              return;
            }
            await renderTab(ctx, i, uid, tab, parts[4], undefined, prepareAction);
            return;
          }
          case 'feedall': {
            // The dashboard and alert DM both bind meals to the owner and park.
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
            await renderTab(ctx, i, i.user.id, 'animals', parts[3], report ? `${head}\n\n${report}` : head);
            return;
          }
          case 'goto': {
            const [, , target, owner, park] = parts;
            if (i.user.id !== owner) {
              await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral });
              return;
            }
            // These views have their own controls. Keep the dashboard intact.
            if (target === 'landmark' || target === 'guests' || target === 'roster') {
              const view = parts.length === 5 && !i.component?.disabled && withDashboardPark(ctx, owner, park, key => {
                prepareAction?.();
                if (target === 'landmark') return landmarkCard(lotSnapshot(ctx, owner)!);
                if (target === 'guests') return guestsPayload(ctx, owner);
                settleEscapes(ctx, owner);
                return dinoListPayload(ctx, owner, 1, key);
              });
              await i.reply(view ? { ...view, flags: MessageFlags.Ephemeral } : EXPIRED_DASHBOARD);
              return;
            }
            if (target === 'lots') {
              // Public hatch follow-through opens a separate private Lots card.
              const snapshot = lotSnapshot(ctx, owner);
              if (!snapshot) {
                await i.reply(EXPIRED_DASHBOARD);
                return;
              }
              const built = lotsTab(snapshot.user, snapshot.lots, snapshot.key);
              // Unlike landmarkPayload/guestsPayload/dinoListPayload, lotsPayload appends a
              // tab row on EVERY call, so this one has to be stripped rather than merely not
              // added. A decision, not an oversight: a tab click on this ephemeral would
              // advance THIS message, handing the player a second, parallel park card beside
              // the one they opened it from. The Build menu it keeps mints park:build:<uid>:<park>,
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
            if (i.user.id !== uid) { await i.reply({ content: 'Not your park.', flags: MessageFlags.Ephemeral }); return; }
            // Older public /build buttons have only an owner and a non-reused
            // lot ID. Require that exact owned paddock before preparing progress.
            const legacy = parts.length === 4 && i.message.flags?.has(MessageFlags.Ephemeral) === false;
            const expected = legacy ? parkControlKey(ctx, uid) : parts[4];
            const lotId = Number(parts[3]);
            const source = legacy || (parts.length === 5 && i.message.flags?.has(MessageFlags.Ephemeral));
            const pick = source && !i.component?.disabled && withDashboardPark(ctx, uid, expected, key => {
              // Escape settlement never frees a slot. Eligible unassigned
              // dinosaurs have paused hunger, so refusal needs no writes.
              const choices = assignableDinosFor(ctx, uid, lotId);
              if (choices?.hasRoom && choices.dinos.length) {
                prepareAction?.();
                settleEscapes(ctx, uid);
              }
              return choices && { ...choices, key };
            });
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
              components: [buildDinoSelectRow(i.user.id, pick.lot.id, pick.key, pick.dinos.map((d) => ({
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
            if (parts.length !== 4 || i.component?.disabled) {
              await i.reply(EXPIRED_DASHBOARD);
              return;
            }
            await renderTab(ctx, i, uid, 'lots', parts[3], undefined, prepareAction);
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
              const lot = withDashboardPark(ctx, uid, parts[6], parkKey =>
                buildLot(ctx, uid, kind, { prepareAction, quote: { count, price, parkKey, warnedDiet: parts[7] } }));
              if (!lot) {
                await i.reply(EXPIRED_DASHBOARD);
                return;
              }
              const result = `🏗️ Built **${lot.name}** (lot #${lot.id}).`;
              const assignment = () => {
                if (lot.type !== 'paddock') return;
                return ctx.db.transaction(() => {
                  if (parkControlKey(ctx, uid) !== parts[6]) return;
                  // The last empty paddock can become a facility during delivery.
                  return stillOwnsPaddock(ctx, uid, lot.id) ? [buildDinoRow(uid, lot.id, parts[6])] : undefined;
                }, { behavior: 'deferred' });
              };
              await deliverReceipt(i, result, async () => {
                await renderTab(ctx, i, i.user.id, 'lots', parts[6], result);
                const assign = assignment();
                if (assign) {
                  await i.followUp({
                    content: `**${lot.name}** (lot #${lot.id}) is empty — put a dino in it.`,
                    components: assign,
                    flags: MessageFlags.Ephemeral,
                  });
                }
              }, assignment);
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
            const lot = ctx.db.transaction(() => {
              if (parts[6] && parts[6] !== parkControlKey(ctx, uid)) return;
              return ctx.db.select().from(schema.lots)
                .where(and(eq(schema.lots.id, lotId), eq(schema.lots.userId, uid))).get() ?? null;
            });
            if (lot === undefined) {
              await i.reply({ content: 'Your park changed. Open /park view for a fresh quote.', flags: MessageFlags.Ephemeral });
              return;
            }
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
              await i.reply({ content: 'Open /park view for a fresh quote.', flags: MessageFlags.Ephemeral });
              return;
            }
            try {
              const upgraded = withDashboardPark(ctx, uid, parts[6], parkKey =>
                upgradeLot(ctx, uid, lotId, expected, { price, parkKey }, prepareAction));
              if (!upgraded) {
                await i.reply(EXPIRED_DASHBOARD);
                return;
              }
              const result = `⬆️ **${upgraded.name}** is now level ${upgraded.level}.`;
              await deliverReceipt(i, result, () => renderTab(ctx, i, i.user.id, 'lots', parts[6], result));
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
function lotsTab(user: User, lots: Lot[], park: string) {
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
  return lotsPayload(user, lots, lotSlots(user.ratingHighWater), { buildable, upgradable, park });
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
  ctx: Ctx, i: ButtonInteraction, ownerId: string, tab: ParkTab, key: string, content?: string, prepareAction?: () => Ctx,
): Promise<void> {
  const receipt = i.customId.startsWith('park:feedall:');
  if (tab === 'park') {
    await i.deferUpdate();
    const base = dashboardSnapshot(ctx, ownerId, key, false, prepareAction);
    if (!base) {
      await i.followUp({ content: 'Your park changed. Open /park view again.', flags: MessageFlags.Ephemeral });
      return;
    }
    const park = await renderOwnerMap(base.grounds, base.card);
    await i.editReply({ content: content ?? '', ...park, attachments: [] });
    return;
  }
  const render = () => {
    if (!receipt) {
      prepareAction?.();
      settleEscapes(ctx, ownerId);
    }
    if (tab === 'animals') {
      const { user, dinos, clockDinos } = toClockDinos(ctx, ownerId);
      const nowMs = ctx.now();
      const inv = ctx.economy.getFoodInventory(ownerId);
      const foodLine = (Object.entries(inv) as Array<[FoodId, number]>)
        .map(([id, q]) => `${foodEmoji(id)}${FOODS[id].name} ×${q}`).join(' · ') || 'none — /shop food';
      return animalsPayload(user, dinos.length, {
        park: key,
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
    }
    const user = ctx.db.select().from(schema.users)
      .where(eq(schema.users.discordId, ownerId)).get()!;
    if (tab === 'lots') {
      const lots = ctx.db.select().from(schema.lots).where(eq(schema.lots.userId, ownerId)).all();
      return lotsTab(user, lots, key);
    }
    // Only an initial /park view updates the legacy high-water mark.
    return prestigePayload({ ...user, parkRating: liveRating(ctx, ownerId) }, {
      park: key, attendance: attendanceOf(ctx, ownerId).attendance,
      earnedTiers: earnedTierCount(ctx, ownerId),
      legacyRank: legacyRank(ctx, ownerId),
      seasonBadges: seasonBadges(ctx, ownerId),
      landmark: landmarkFor(user.landmarkTier),
    });
  };
  const built = receipt ? mealReceiptView(ctx, ownerId, key, render) : withDashboardPark(ctx, ownerId, key, render);
  if (!built) {
    // A committed purchase still deserves a receipt, without replacement controls.
    await i.reply(content ? { content, flags: MessageFlags.Ephemeral } : EXPIRED_DASHBOARD);
    return;
  }
  const payload = { content: content ?? '', ...built, attachments: [] };
  if (i.deferred) await i.editReply(payload);
  else await i.update(payload);
}
