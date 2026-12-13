import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder, StringSelectMenuBuilder, StringSelectMenuOptionBuilder } from 'discord.js';
import type { Lot, User } from './service.js';
import { emojiTag } from '../../core/emojis.js';
import { eventHeaderLine } from '../world/embeds.js';
import type { LandmarkDef } from '../../data/landmarks.js';
import { assetImage, attach, dinoImage } from '../../core/images.js';
import type { Featured } from './showcase.js';
import type { LegacyTier } from './ranks.js';
import { FACILITIES } from '../../data/facilities.js';
import { nextLotSlot } from '../../data/progression.js';
import { ATTENDANCE_MAX } from '../../data/attendance.js';
import { seasonNumberOf } from '../../core/world.js';

const LOT_EMOJI: Record<string, string> = {
  carnivore_paddock: 'dw_lot_carnivore', herbivore_paddock: 'dw_lot_herbivore',
  food_court: 'dw_lot_food_court', hatchery_lab: 'dw_lot_hatchery', visitor_center: 'dw_lot_visitor',
  gene_lab: 'dw_lot_genelab',
};

// Single source of truth for the dashboard's header key list: exported so
// tests/world-module.test.ts's per-key anyModRelevant tests exercise this
// exact array, not a duplicated literal that could silently drift from it.
export const PARK_HEADER_KEYS = ['income'] as const;

/**
 * The PARK tab — the default screen of /park view. Deliberately keeps its old exported
 * name: visit.ts and a large part of the suite resolve it, and a rename would be churn
 * with no behavioural payoff.
 *
 * Cash and Rating are columns of the users row the caller already holds, so they cost
 * nothing and render on every tab as a header strip. `attention` is a SUM the caller
 * computes from one shared toClockDinos pass — the three underlying counts are free once
 * that read is paid for, and splitting them across tabs would pay it twice.
 */
export function dashboardPayload(
  user: User, pending: number,
  opts: { attention?: number; capped?: boolean; now?: number; motto?: string;
          dinoCount?: number; visit?: VisitMode; hub?: boolean } = {},
) {
  const attention = opts.attention ?? 0;
  const dinoValue = attention > 0
    ? `${opts.dinoCount ?? 0} · ⚠️ ${attention} need attention`
    : String(opts.dinoCount ?? 0);
  const embed = new EmbedBuilder()
    .setTitle(`🏞️ ${user.parkName}`)
    .setColor(0x3ba55c)
    .setDescription([
      eventHeaderLine(opts.now ?? 0, PARK_HEADER_KEYS),
      opts.motto ? `*“${opts.motto}”*` : '',
    ].filter(Boolean).join('\n'))
    .addFields(
      { name: `${emojiTag('dw_cash')} Cash`, value: user.cash.toLocaleString(), inline: true },
      { name: `${emojiTag('dw_star')} Rating`, value: (user.parkRating / 100).toFixed(1), inline: true },
      { name: '🦕 Dinos', value: dinoValue, inline: true },
    );
  if (opts.capped) {
    embed.addFields({ name: '⛔ Income capped', value: 'Idle earnings hit the Visitor Center cap — collect now to restart them.' });
  }
  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  // Collect stays the FIRST button of the FIRST row: tests/park.test.ts reads
  // components[0].toJSON().components[0] positionally. Never reorder these two rows.
  if (!opts.visit) {
    components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId('park:collect').setEmoji(emojiTag('dw_cash'))
        .setLabel(`Collect ${pending.toLocaleString()}`).setStyle(ButtonStyle.Success),
    ));
    if (opts.hub) {
      // A RAW STRING, deliberately: park must not import the hub module. The hub imports
      // park, and one import back would make the pair a cycle and end the leaf property the
      // whole design rests on. Gated on the module flag because ModuleRegistry filters to
      // enabled modules — an ungated mint is a button that silently does nothing.
      //
      // Second, never first: Collect is pinned to components[0].components[0] positionally
      // by tests/park.test.ts. Inside the !visit block, because a visited card must not
      // offer the owner's hub any more than it offers their Collect.
      components[0]!.addComponents(
        new ButtonBuilder().setCustomId(`hub:open:${user.discordId}`)
          .setLabel('🧭 What now?').setStyle(ButtonStyle.Secondary),
      );
    }
  }
  components.push(tabRow(user.discordId, 'park', opts.visit));
  const payload: {
    embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[]; files?: AttachmentBuilder[];
  } = { embeds: [embed], components };
  return payload;
}

/**
 * The ANIMALS tab. The three attention counts share one toClockDinos pass in the caller —
 * they are free once it is paid for, which is why they live together rather than being
 * split across tabs.
 */
export function animalsPayload(
  user: User, dinoCount: number,
  opts: { escaped?: number; atRisk?: number; mismatch?: number; foodLine?: string;
          featured?: Featured | null; visit?: VisitMode } = {},
) {
  const embed = new EmbedBuilder()
    .setTitle(`🦕 ${user.parkName} — Animals`)
    .setColor(0x3ba55c)
    .addFields(
      { name: '🦕 Dinos', value: String(dinoCount), inline: true },
      { name: `${emojiTag('dw_food')} Food`, value: opts.foodLine ?? 'none — /shop food', inline: true },
    );
  if (opts.featured) {
    embed.addFields({ name: '🦖 Featured', value: opts.featured.name, inline: true });
  }
  // A SUM of issues, not distinct dinos, unlike the Park tab's `attention` marker: a dino
  // that is both off-diet and at-risk appears in both lines here on purpose, since this tab
  // lists issues, not dinos.
  const parts: string[] = [];
  if (opts.escaped) parts.push(`${emojiTag('dw_alert')} ${opts.escaped} escaped — /rescue`);
  if (opts.atRisk) parts.push(`${emojiTag('dw_hunger')} ${opts.atRisk} at risk`);
  if (opts.mismatch) parts.push(`⚠️ ${opts.mismatch} wrong habitat`);
  if (parts.length) {
    embed.addFields({ name: '⚠️ Needs attention', value: parts.join('\n') });
  }
  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  // park:feedall re-renders THIS tab in place with a result line (the 'feedall' case in
  // the park component handler). Full roster deliberately does NOT reuse the pre-existing
  // park:dinos:<uid>:<page> id — that id's handler (case 'dinos') does an i.update that
  // replaces the tab card's own components with dinoListPayload's, which drop to zero
  // buttons once the roster fits on one page, destroying the navigation the player is
  // standing in. park:goto:roster:<uid> instead routes through the 'goto' case's own
  // `roster` branch, which opens dinoListPayload as a NEW ephemeral reply and leaves this
  // card untouched — the same pattern goto already uses for Landmark and Guests. Paging
  // inside that ephemeral reply still uses park:dinos under the hood (pageRow mints it),
  // which is correct there: i.update on an ephemeral roster message only ever touches that
  // message, never this one.
  if (!opts.visit) {
    components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`park:feedall:${user.discordId}`)
        .setLabel('🍖 Feed all').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`park:goto:roster:${user.discordId}`)
        .setLabel('📋 Full roster').setStyle(ButtonStyle.Secondary),
    ));
  }
  components.push(tabRow(user.discordId, 'animals', opts.visit));
  const payload: {
    embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[]; files?: AttachmentBuilder[];
  } = { embeds: [embed], components };
  // Two attach() calls, never a hand-assigned files array. Order is upload order and the
  // names differ (dino_roster.webp vs <archetype>-<diet>.webp, or a per-species override),
  // so neither can shadow the other's attachment:// URL. dinoImage, not assetImage: a
  // species with its own portrait overrides the shared archetype art. The featured ternary
  // guards domain data (is anything featured) — it stays outside attach, since that is not
  // an asset miss.
  // user.discordId seeds the banner — the park's OWNER, not the viewer. This tab is
  // reachable on someone else's card (park:directtab carries a target), and the seed has to
  // be a property of the card so a visitor and the owner see the same one.
  attach(embed, payload, 'image', assetImage('banners', 'dino_roster', user.discordId));
  attach(embed, payload, 'thumbnail',
    opts.featured ? dinoImage(opts.featured.speciesId, opts.featured.archetype, opts.featured.diet) : null);
  return payload;
}

/**
 * The LOTS tab. Build and Upgrade both arrive as select menus here.
 */
export function lotsPayload(
  user: User, lots: Lot[], slots: number,
  opts: { visit?: VisitMode;
          buildable?: Array<{ kind: string; name: string; cost: number }>;
          upgradable?: Array<{ lotId: number; name: string; level: number; cost: number }> } = {},
) {
  const embed = new EmbedBuilder()
    .setTitle(`🏗️ ${user.parkName} — Lots`)
    .setColor(0x3ba55c)
    .addFields(
      { name: '🏗️ Built', value: lots.map((l) => {
        const e = emojiTag(LOT_EMOJI[l.kind] ?? '');
        return `#${l.id} ${e ? `${e} ` : ''}${l.name} (lvl ${l.level})`;
      }).join('\n') || 'Nothing built yet — `/build` to start.', inline: false },
      { name: 'Slots', value: `${lots.length} / ${slots} used`, inline: true },
    );
  const components: Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>> = [];
  const buildable = opts.buildable ?? [];
  if (!opts.visit && buildable.length > 0) {
    components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`park:build:${user.discordId}`)
        .setPlaceholder('Build…')
        // Discord caps a select at 25 options. Six kinds exist today; the slice is
        // insurance against a future catalog, not a live constraint.
        .addOptions(buildable.slice(0, 25).map((b) => new StringSelectMenuOptionBuilder()
          // The value is the KIND alone — an identity, never a price. Cost is re-derived
          // by buildLot at execution; this label is a display copy nothing reads back.
          .setValue(b.kind)
          .setLabel(`${b.name} — ${b.cost.toLocaleString('en-US')} cash`))),
    ));
  } else if (!opts.visit) {
    const missing = Object.values(FACILITIES).find(f => !lots.some(lot => lot.kind === f.kind));
    const next = nextLotSlot(user.ratingHighWater);
    let guidance = 'Every lot slot is unlocked.';
    if (next) guidance = 'No room for another lot — raise your park rating for more slots.';
    else if (lots.length === slots && missing) guidance = `Use \`/build kind:${missing.kind}\` to preview replacing an empty paddock with a missing facility.`;
    embed.addFields({
      name: 'Building', value: guidance,
      inline: false,
    });
  }
  const upgradable = opts.upgradable ?? [];
  if (!opts.visit && upgradable.length > 0) {
    components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`park:upgrade:${user.discordId}`)
        .setPlaceholder('Upgrade…')
        .addOptions(upgradable.slice(0, 25).map((u) => new StringSelectMenuOptionBuilder()
          // <lotId>:<expectedLevel> — the level it was minted for is the staleness anchor.
          // upgradeCostFor is a pure function of (kind, level), so without it a stale
          // option silently charges the NEXT rung's price: measured worst case is a
          // hatchery_lab label reading 25,000 against a 2,250,000 charge, 90x.
          .setValue(`${u.lotId}:${u.level}`)
          .setLabel(`#${u.lotId} ${u.name} → lvl ${u.level + 1} — ${u.cost.toLocaleString('en-US')} cash`))),
    ));
  }
  components.push(tabRow(user.discordId, 'lots', opts.visit));
  const payload: {
    embeds: EmbedBuilder[];
    components: Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>>;
    files?: AttachmentBuilder[];
  } = { embeds: [embed], components };
  attach(embed, payload, 'image', assetImage('banners', 'lots'));
  return payload;
}

/**
 * A yes/no confirm rendered onto the card the player is already standing on, rather than
 * an ephemeral follow-up: the Lots tab must not be left displaying a state it is about to
 * change, and an ephemeral would accumulate one message per attempt.
 *
 * The thing being bought rides in `yesId`, never in this builder — see the
 * park:landmark:buy incident. This builder only renders what it is handed.
 */
export function confirmPayload(user: User, question: string, yesId: string, noId: string, yesLabel: string) {
  const embed = new EmbedBuilder()
    .setTitle(`🏗️ ${user.parkName} — Confirm`)
    .setColor(0xc9a227)
    .setDescription(question)
    .addFields({ name: `${emojiTag('dw_cash')} Your cash`, value: user.cash.toLocaleString(), inline: true });
  return {
    // content: '' for the same reason every renderTab branch sets it — discord.js drops an
    // OMITTED content key from the request body and Discord then leaves the message's
    // existing content unchanged, so a previous result line ("Built Gene Lab (lot #4).")
    // would sit pinned above a spend that has not happened yet.
    content: '',
    embeds: [embed],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(yesId).setLabel(yesLabel).setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(noId).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      ),
      // The tab row is RETAINED. A player mid-confirm must never be one click from losing
      // navigation — the same reason routed surfaces reply ephemerally instead of updating
      // the tab card away. Never `visit`: menus are suppressed on a visited card, so this
      // builder is only ever reached by the owner.
      tabRow(user.discordId, 'lots'),
    ],
    // REQUIRED, not redundant: the Lots tab this update replaces attaches
    // banners/lots.webp, and a payload carrying neither `files` nor an explicit
    // `attachments` leaves that upload behind as an orphan attachment card.
    attachments: [],
  };
}

/**
 * The PRESTIGE tab. Takes `legacyRank` as a VALUE — the caller decides whether to read it
 * with the pure `legacyRank()` or to latch the high-water with `bumpLegacyBest()`. This
 * builder must never call either: it renders other players' cards too.
 */
export function prestigePayload(
  user: User,
  opts: { attendance?: number; earnedTiers?: number; legacyRank?: LegacyTier | null;
          seasonBadges?: { count: number; latest: number | null }; landmark?: LandmarkDef | null;
          visit?: VisitMode } = {},
) {
  const embed = new EmbedBuilder()
    .setTitle(`🏛️ ${user.parkName} — Prestige`)
    .setColor(0xc9a227)
    .addFields(
      { name: `${emojiTag('dw_star')} Rating`, value: (user.parkRating / 100).toFixed(1), inline: true },
      { name: '🎡 Attendance', value: `${(opts.attendance ?? 0).toLocaleString()} / ${ATTENDANCE_MAX.toLocaleString()}`, inline: true },
    );
  const earnedTiers = opts.earnedTiers ?? 0;
  if (earnedTiers > 0) {
    embed.addFields({ name: '🏆 Achievements', value: `${earnedTiers} tier${earnedTiers === 1 ? '' : 's'} earned`, inline: true });
  }
  if (opts.legacyRank) {
    embed.addFields({ name: '🏛️ Legacy', value: `${opts.legacyRank.title} (rank ${opts.legacyRank.rank})`, inline: true });
  }
  if (opts.seasonBadges && opts.seasonBadges.count > 0) {
    const { count, latest } = opts.seasonBadges;
    embed.addFields({
      name: '🎖️ Seasons',
      value: `${count} badge${count === 1 ? '' : 's'}${latest === null ? '' : ` · latest Season ${seasonNumberOf(latest)}`}`,
      inline: true,
    });
  }
  embed.addFields({
    name: '🏛️ Landmark',
    value: opts.landmark ? `Tier ${opts.landmark.tier} — ${opts.landmark.name}` : 'None yet',
    inline: true,
  });
  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  // park:goto:landmark and park:goto:guests both route through the 'goto' case of the
  // park component handler, which replies ephemerally with the routed payload and leaves
  // this tab card untouched — the same pattern the Animals tab's Full roster button uses
  // via park:goto:roster.
  if (!opts.visit) {
    components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`park:goto:landmark:${user.discordId}`)
        .setLabel('🏛️ Landmark').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`park:goto:guests:${user.discordId}`)
        .setLabel('🎡 Guests').setStyle(ButtonStyle.Secondary),
    ));
  }
  components.push(tabRow(user.discordId, 'prestige', opts.visit));
  const payload: {
    embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[]; files?: AttachmentBuilder[];
  } = { embeds: [embed], components };
  attach(embed, payload, 'image', assetImage('banners', 'landmark'));
  return payload;
}

// Set a rendered PNG as the embed's image and attach it. Mutates the (freshly built)
// embed in place and preserves components (e.g. the Collect button).
//
// APPENDS to `files` rather than assigning. Every call site hands this a dashboardPayload-
// derived payload — the Park tab, at all three of its call sites: /park view's own execute,
// renderTab's park branch, and visitPayload — and dashboardPayload itself attaches nothing
// today (the featured dino's thumbnail moved to the Animals tab, via animalsPayload's own
// attach() calls), so `files` is always undefined going in. Kept as an append rather than an
// assignment anyway: a hand assignment would silently drop any upload a future Park-tab
// feature adds, the same class of defect that shipped three attachment bugs in round 2 (see
// the repo CLAUDE.md note). park.png goes last, so call order stays upload order.
export function withParkImage<T extends { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] }>(
  payload: T, png: Buffer,
): T & { files: AttachmentBuilder[] } {
  payload.embeds[0].setImage('attachment://park.png');
  return { ...payload, files: [...(payload.files ?? []), new AttachmentBuilder(png, { name: 'park.png' })] };
}

// No setEmoji here on purpose: rarityEmoji and friends return '' with no emoji map
// loaded (always true in tests), and setEmoji throws on that rather than degrading —
// see the repo-wide note on this. The unicode glyph lives in the title text instead.
export function landmarkPayload(user: User, current: LandmarkDef | null, next: LandmarkDef | null) {
  const embed = new EmbedBuilder()
    .setTitle('🏛️ Park Landmark')
    .setColor(0xc9a227)
    .setDescription(current
      ? `**${user.parkName}** is crowned by the **${current.name}**.`
      : `**${user.parkName}** has no landmark yet. It buys nothing but standing.`)
    .addFields(
      { name: 'Built', value: current ? `Tier ${current.tier} — ${current.name}` : 'Nothing yet', inline: true },
      { name: 'Next', value: next ? `${next.name} — ${next.cost.toLocaleString('en-US')} cash` : 'The ladder is complete', inline: true },
    );
  const payload: {
    embeds: EmbedBuilder[];
    components: ActionRowBuilder<ButtonBuilder>[];
    files?: AttachmentBuilder[];
  } = { embeds: [embed], components: [] };
  if (next) {
    // The OFFERED tier travels in the customId — the hatch:crack:<eggId> /
    // dex:page:<uid>:<page>:<slugs> precedent — because the label is frozen the moment
    // this message is posted while buyLandmark re-derives current+1 on every click. The
    // handler rejects any rung that is no longer next. Worst case 40 of Discord's 100
    // characters: 18 for the prefix, 20 for a snowflake, 1 colon, 1 digit of tier.
    payload.components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`park:landmark:buy:${user.discordId}:${next.tier}`)
        .setLabel(`Build ${next.name}`).setStyle(ButtonStyle.Primary),
    ));
  }
  // attach(), never a hand-assigned payload.files — the idiom that shipped three
  // attachment defects in round 2 and is banned outright by tests/images.test.ts.
  // `components` stays non-optional: tests/landmarks.test.ts indexes components[0]
  // directly to read the buy button's customId back.
  attach(embed, payload, 'image', assetImage('banners', 'landmark'));
  return payload;
}

/** A scoped visit binds every tab to the server where the owner shared this park. */
export type VisitMode = boolean | { tourGuildId: string; grantId: string };
export type ParkTab = 'park' | 'animals' | 'lots' | 'prestige';

// Order is display order AND the order tabRow mints buttons in; tests pin it.
export const PARK_TABS: readonly ParkTab[] = ['park', 'animals', 'lots', 'prestige'];

const TAB_LABEL: Record<ParkTab, { label: string; emoji: string }> = {
  park: { label: 'Park', emoji: '🏞️' },
  animals: { label: 'Animals', emoji: '🦕' },
  lots: { label: 'Lots', emoji: '🏗️' },
  prestige: { label: 'Prestige', emoji: '🏛️' },
};

// The tab segment is CLIENT-supplied, so it is validated against the real union rather
// than cast — the parseDexFilters rule. `__proto__` and `constructor` are the reason this
// is an array membership test and not a lookup into TAB_LABEL: a prototype key reads back
// truthy from a plain object, which is exactly the hole buildLot has.
export function isParkTab(s: string): s is ParkTab {
  return (PARK_TABS as readonly string[]).includes(s);
}

/**
 * The navigation row. `id` is the OWNER's id for the own-park family and the TARGET's id
 * for the visit family — the visit tabs deliberately carry a target and are not owner
 * checked, the same shape park:tour already uses.
 *
 * Unicode glyphs in the label, never emojiTag/setEmoji: the app-emoji map returns '' when
 * unloaded and setEmoji throws on that rather than degrading.
 */
export function tabRow(id: string, active: ParkTab, visit: VisitMode = false): ActionRowBuilder<ButtonBuilder> {
  const action = typeof visit === 'object' ? `tourtab:${visit.tourGuildId}` : visit ? 'directtab' : 'tab';
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    ...PARK_TABS.map((t) => new ButtonBuilder()
      .setCustomId(`park:${action}:${id}:${t}`)
      .setLabel(`${TAB_LABEL[t].emoji} ${TAB_LABEL[t].label}`)
      .setStyle(t === active ? ButtonStyle.Primary : ButtonStyle.Secondary)
      // The active tab is disabled so a click cannot re-render the screen already shown —
      // and this is a UX affordance ONLY, never a lock: the router guard does not read
      // `disabled`, so every handler still validates for itself.
      .setDisabled(t === active)),
  );
}

/**
 * The follow-through assign control, in whichever of its three shapes the eligibility list
 * dictates. Always exactly one button, chosen AT MINT TIME:
 *
 *   one eligible → park:assign:<uid>:<dinoId>:<lotId>   the lot rides in the id
 *   several      → park:assignpick:<uid>:<dinoId>       opens assignSelectRow below
 *   none         → park:goto:lots:<uid>                 go build one instead
 *
 * The lot id is in the id and not merely in the label because a Discord message is durable
 * and its label is never re-derived; assignDino (src/modules/park/dinos.ts) is the sole
 * authority on that lot at write time — the handler itself does not re-check it.
 *
 * The owner uid is in every one of the three because these rows land on PUBLIC messages —
 * the hatch reveal above all — where anyone in the channel can click.
 *
 * Unicode glyphs in the label, never emojiTag/setEmoji — the same reason tabRow gives: the
 * app-emoji map returns '' when unloaded and setEmoji throws on that rather than degrading.
 */
export function assignRow(
  userId: string, dinoId: number, eligible: Lot[],
): ActionRowBuilder<ButtonBuilder> {
  const button = eligible.length === 1
    ? new ButtonBuilder().setCustomId(`park:assign:${userId}:${dinoId}:${eligible[0]!.id}`)
      .setLabel(`🦕 Assign to #${eligible[0]!.id}`).setStyle(ButtonStyle.Success)
    : eligible.length > 1
      ? new ButtonBuilder().setCustomId(`park:assignpick:${userId}:${dinoId}`)
        .setLabel('🦕 Assign… ▼').setStyle(ButtonStyle.Success)
      : new ButtonBuilder().setCustomId(`park:goto:lots:${userId}`)
        .setLabel('🏗️ Build a paddock').setStyle(ButtonStyle.Secondary);
  return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
}

/**
 * The menu park:assignpick opens. A value is the lot id and nothing else — an identity,
 * never a price and never a capacity — so a stale option cannot describe a lot it no longer
 * names. The handler re-derives eligibility itself; the router only proves the value was
 * one this menu offered.
 *
 * Sliced at 25 for Discord's option cap. The live lot-slot ceiling is
 * `BASE_LOT_SLOTS_FALLBACK + LOT_SLOT_THRESHOLDS.length` (src/data/progression.ts), well
 * under 25, so the slice is insurance rather than a live constraint — the same shape
 * lotsPayload's two menus use.
 *
 * NEVER call this with an empty list: checked against the installed @discordjs/builders
 * (1.14.1), `addOptions([])` does NOT throw here — it silently builds `{"options":[]}` — so
 * an empty list reaches Discord's REST layer intact and is rejected there, live, as a broken
 * message, not caught locally. The handler checks for an empty eligible list before it
 * reaches this builder.
 */
export function assignSelectRow(
  userId: string, dinoId: number, eligible: Lot[],
): ActionRowBuilder<StringSelectMenuBuilder> {
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`park:assignsel:${userId}:${dinoId}`)
      .setPlaceholder('Pick a paddock…')
      .addOptions(eligible.slice(0, 25).map((l) => new StringSelectMenuOptionBuilder()
        .setValue(String(l.id))
        .setLabel(`#${l.id} ${l.name} (lvl ${l.level})`))),
  );
}

/**
 * The follow-through on a freshly built paddock: one button that opens a private menu of the
 * dinos that could move in. Minted by BOTH build paths — the /build slash reply and the
 * park:construct confirm behind the Lots tab's Build… dropdown — which is why the id and the
 * label live here and are written nowhere else.
 *
 * A button rather than the menu itself, because the /build reply is a PUBLIC message: a
 * select sitting on it would be visible to the channel, and the roster it lists is the
 * owner's business. The button carries the owner uid so a bystander's click is refused, and
 * the lot id so the handler re-reads that exact lot instead of trusting the label.
 *
 * Unicode glyph in the label, never emojiTag/setEmoji — the same reason tabRow gives.
 */
export function buildDinoRow(userId: string, lotId: number): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`park:builddino:${userId}:${lotId}`)
      .setLabel('🦕 Assign a dino').setStyle(ButtonStyle.Primary),
  );
}

/**
 * The menu park:builddino opens. This is assignSelectRow's MIRROR and the two are easy to
 * confuse, so state it plainly: there the lot varies and a value is a LOT id; here the lot is
 * fixed in the customId and a value is a DINO id. Wiring one where the other belongs compiles
 * cleanly and silently assigns the wrong pair.
 *
 * A value is the dino id and nothing else — an identity, never a diet and never a capacity —
 * so a stale option cannot describe a dino it no longer names. The handler re-derives
 * everything; the router only proves the value was one this menu offered.
 *
 * Labels are passed in already rendered: this file has no species lookup and should not grow
 * one. Sliced at 25 for Discord's option cap, which a roster genuinely reaches.
 */
export function buildDinoSelectRow(
  userId: string, lotId: number, dinos: Array<{ id: number; label: string }>,
): ActionRowBuilder<StringSelectMenuBuilder> {
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`park:builddinosel:${userId}:${lotId}`)
      .setPlaceholder('Pick a dino…')
      .addOptions(dinos.slice(0, 25).map((d) => new StringSelectMenuOptionBuilder()
        .setValue(String(d.id))
        .setLabel(d.label))),
  );
}
