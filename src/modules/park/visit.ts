import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, SnowflakeUtil } from 'discord.js';
import type { AttachmentBuilder, ButtonInteraction, ChatInputCommandInteraction, Guild } from 'discord.js';
import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, eq, gt, lt, ne, or } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { currentMemberJoins } from '../leaderboards/membership.js';
import { withParkImage } from './embeds.js';
import { featuredFor } from './showcase.js';
import { attach, dinoImage } from '../../core/images.js';
import { getSpecies } from '../../data/species/index.js';
import { formatParkRating } from '../../data/progression.js';
import { buildParkSnapshot, describeGrounds, type ParkSnapshot } from './snapshot.js';
import { renderPark } from '../../core/render/client.js';

export interface VisitPayload {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
  files?: AttachmentBuilder[];
}

const shares = schema.parkTourShares;
const parks = schema.users;

export function setTourSharing(ctx: Ctx, guildId: string, userId: string, grantId: string | null): void {
  if (grantId !== null) ctx.db.insert(shares).values({ guildId, userId, grantId }).onConflictDoUpdate({
    target: [shares.guildId, shares.userId], set: { grantId },
  }).run();
  else ctx.db.delete(shares).where(and(eq(shares.guildId, guildId), eq(shares.userId, userId))).run();
}

export function showcaseGrant(ctx: Ctx, guildId: string | null, userId: string): string | undefined {
  if (!guildId) return;
  return ctx.db.select({ id: shares.grantId }).from(shares)
    .where(and(eq(shares.guildId, guildId), eq(shares.userId, userId))).get()?.id;
}

function sharedParks(ctx: Ctx) {
  return ctx.db.select({ id: parks.discordId, rating: parks.parkRating, grantId: shares.grantId }).from(shares)
    .innerJoin(parks, eq(parks.discordId, shares.userId));
}

export function sharedPark(ctx: Ctx, guildId: string, userId: string) {
  return sharedParks(ctx).where(and(eq(shares.guildId, guildId), eq(shares.userId, userId), gt(parks.parkRating, 0))).get();
}

// A Discord interaction ID records the time of the explicit Share. A rejoin
// after that choice closes the park even if the bot was offline during departure.
export function sharedSinceJoin(grantId: string, joinedAt: number | undefined): boolean {
  if (joinedAt === undefined || !Number.isSafeInteger(joinedAt) || !/^[1-9]\d{16,19}$/.test(grantId)) return false;
  return SnowflakeUtil.timestampFrom(grantId) > joinedAt;
}

type Grant = { id: string; grantId: string };
const VERIFY_RETRY = 'Discord could not verify this showcase. Please try again.';

async function verifyShares(ctx: Ctx, guild: Guild | null, guildId: string, candidates: Grant[], deadline: number) {
  if (guild?.id !== guildId) return null;
  const absent = new Set<string>();
  let joins: Map<string, number>;
  try { joins = await currentMemberJoins(guild, candidates.map(row => row.id), deadline, absent); }
  catch { return null; }

  const active: Grant[] = [];
  for (const row of candidates) {
    if (sharedSinceJoin(row.grantId, joins.get(row.id)) && !absent.has(row.id)) active.push(row);
    else if (absent.has(row.id) || joins.has(row.id)) {
      // A concurrent new Share belongs to a different interaction. An outage
      // or incomplete member record must never erase the owner's decision.
      ctx.db.delete(shares).where(and(eq(shares.guildId, guildId), eq(shares.userId, row.id),
        eq(shares.grantId, row.grantId))).run();
    }
  }
  const unknown = candidates.some(row => !absent.has(row.id) && !joins.has(row.id));
  return { active, unknown, joins, absent };
}

/** Keep the tour cursor in saved-score order. Each card displays the current score. */
function* ringPages(ctx: Ctx, guildId: string, limit: number, afterUserId?: string) {
  const current = afterUserId ? sharedPark(ctx, guildId, afterUserId) : undefined;
  const eligible = and(eq(shares.guildId, guildId), gt(parks.parkRating, 0),
    afterUserId ? ne(parks.discordId, afterUserId) : undefined);
  const after = (row: { rating: number; id: string }) => or(lt(parks.parkRating, row.rating),
    and(eq(parks.parkRating, row.rating), gt(parks.discordId, row.id)));
  const before = current && or(gt(parks.parkRating, current.rating),
    and(eq(parks.parkRating, current.rating), lt(parks.discordId, current.id)));
  // Resume by the last row's values, even when the previous page was pruned.
  for (const interval of current ? [after(current), before] : [undefined]) {
    let cursor: ReturnType<typeof after>;
    while (true) {
      const rows = sharedParks(ctx).where(and(eligible, interval, cursor))
        .orderBy(desc(parks.parkRating), asc(parks.discordId)).limit(limit).all();
      if (!rows.length) break;
      yield rows;
      if (rows.length < limit) break;
      cursor = after(rows[rows.length - 1]);
    }
  }
}

export function nextInRing(ctx: Ctx, guildId: string, afterUserId?: string): string | null {
  for (const page of ringPages(ctx, guildId, 1, afterUserId)) return page[0].id;
  return null;
}

interface VisitCheck {
  joinedAt: number | undefined;
  next?: Grant;
}

// Check the owner and potential successors together after rendering. A slow
// renderer never consumes the final verification budget. Unknown membership
// hides a park without revoking the grant.
export async function verifyVisit(ctx: Ctx, guild: Guild | null, guildId: string, owner: Grant): Promise<VisitCheck | null> {
  const deadline = performance.now() + 10_000;
  const pages = ringPages(ctx, guildId, 25, owner.id);
  let page = pages.next();
  do {
    const rows = page.done ? [owner] : [owner, ...page.value];
    const checked = await verifyShares(ctx, guild, guildId, rows, deadline);
    if (!checked) {
      if (page.done) return null;
      break;
    }
    if (checked.absent.has(owner.id)) return { joinedAt: undefined };
    const joinedAt = checked.joins.get(owner.id);
    if (joinedAt === undefined) return null;
    if (!sharedSinceJoin(owner.grantId, joinedAt)) return { joinedAt };
    const next = checked.active.find(row => row.id !== owner.id);
    if (next) return { joinedAt, next };
    page = pages.next();
    if (page.done) return { joinedAt };
  } while (performance.now() < deadline);

  // Next is optional. Reserve one bounded lookup of the owner alone if
  // successor discovery stalls. Never reuse an earlier membership result.
  const solo = await verifyShares(ctx, guild, guildId, [owner], performance.now() + 5_000);
  if (!solo || solo.unknown) return null;
  return { joinedAt: solo.absent.has(owner.id) ? undefined : solo.joins.get(owner.id) };
}

function nextParkRow(guildId: string, targetUserId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`park:tour:${guildId}:${targetUserId}`)
      .setLabel('Next park ▶').setStyle(ButtonStyle.Secondary),
  );
}

export const SHOWCASE_UNAVAILABLE = 'This park has no shared showcase in this server. Open /park tour to browse.';

export async function renderShowcaseMap(ctx: Ctx, target: string, guildId: string, grant: string) {
  if (!grant || showcaseGrant(ctx, guildId, target) !== grant) return null;
  const snapshot = buildParkSnapshot(ctx, target, 'showcase');
  try { return { snapshot, png: await renderPark(snapshot) }; }
  catch { return null; }
}

/** After the final Discord or renderer await, read the current grant and curated fields for delivery. */
export function visitPayload(ctx: Ctx, target: string, guildId: string, grant: string,
  map: { snapshot: ParkSnapshot; png: Buffer } | null, checked: VisitCheck | null): VisitPayload | null {
  if (!checked || !sharedSinceJoin(grant, checked.joinedAt) || showcaseGrant(ctx, guildId, target) !== grant) return null;
  const user = ctx.db.select({ discordId: parks.discordId, parkName: parks.parkName, motto: parks.motto,
    featuredDinoId: parks.featuredDinoId }).from(parks).where(eq(parks.discordId, target)).get();
  if (!user) return null;
  const snapshot = buildParkSnapshot(ctx, target, 'showcase');
  const embed = new EmbedBuilder().setColor(0x3ba55c).setTitle(`🏞️ ${user.parkName}`)
    .addFields({ name: 'Park rating', value: formatParkRating(snapshot.parkRating), inline: true });
  if (user.motto) embed.setDescription(user.motto);
  const next = checked.next && sharedPark(ctx, guildId, checked.next.id)?.grantId === checked.next.grantId
    ? nextParkRow(guildId, target) : null;
  const payload: VisitPayload = { embeds: [embed], components: next ? [next] : [] };
  const featured = featuredFor(ctx, user);
  if (featured) {
    const species = getSpecies(featured.speciesId);
    embed.addFields({ name: 'Featured dinosaur', value: featured.name === species.name ? species.name : `${featured.name} · ${species.name}` });
    attach(embed, payload, 'thumbnail', dinoImage(species.id, species.archetype, species.diet));
  }
  const counts = `${snapshot.lots.length} built lots · ${snapshot.attractions?.length ?? 0} guest attractions`;
  if (map && isDeepStrictEqual(map.snapshot, snapshot)) {
    embed.addFields({ name: 'Park grounds', value: counts });
    return withParkImage(payload, map.png, describeGrounds(snapshot));
  }
  embed.addFields({ name: 'Park grounds', value: `${counts}\n${describeGrounds(snapshot)}` });
  return payload;
}

/** Only the owner's explicit slash command can publish a visitor card. */
export async function postShowcase(ctx: Ctx, i: ChatInputCommandInteraction) {
  const guildId = i.guildId;
  const grant = showcaseGrant(ctx, guildId, i.user.id);
  if (!guildId || !grant) {
    await i.reply({ content: 'Choose “Share my park here” in /park tour in the server where you want to post.', flags: MessageFlags.Ephemeral });
    return;
  }
  await i.deferReply();
  const map = await renderShowcaseMap(ctx, i.user.id, guildId, grant);
  const checked = await verifyVisit(ctx, i.guild, guildId, { id: i.user.id, grantId: grant });
  const payload = visitPayload(ctx, i.user.id, guildId, grant, map, checked);
  if (!payload) {
    await i.deleteReply();
    await i.followUp({ content: !checked ? VERIFY_RETRY : 'Showcase sharing changed. Choose Share my park here in /park tour before posting.', flags: MessageFlags.Ephemeral });
    return;
  }
  payload.embeds[0].setFooter({ text: 'Dino World · Open /park view to start your own park.' });
  await i.editReply({ ...payload, allowedMentions: { parse: [] } });
}

export async function openShowcase(ctx: Ctx, i: ChatInputCommandInteraction | ButtonInteraction, target: string, rated = false) {
  const guildId = i.guildId;
  const grant = showcaseGrant(ctx, guildId, target);
  if (!guildId || !grant) { await i.reply({ content: SHOWCASE_UNAVAILABLE, flags: MessageFlags.Ephemeral }); return; }
  if (i.isButton() && i.customId.startsWith('park:tour:') && i.message.flags?.has(MessageFlags.Ephemeral)) await i.deferUpdate();
  else await i.deferReply({ flags: MessageFlags.Ephemeral });
  const closed = (content = SHOWCASE_UNAVAILABLE) => i.editReply({ content, embeds: [], components: [], attachments: [] });
  const deadline = performance.now() + 10_000;
  let owner: Grant = { id: target, grantId: grant };
  if (rated) {
    const origin = i.isButton() ? i.customId.split(':')[3] : undefined;
    // Do not follow a replacement grant created during acknowledgement.
    if (showcaseGrant(ctx, guildId, target) !== grant) { await closed(); return; }
    let found: Grant | undefined;
    let unknown = false;
    for (const page of ringPages(ctx, guildId, 25, origin)) {
      const checked = await verifyShares(ctx, i.guild, guildId, page, deadline);
      if (!checked) { await closed(VERIFY_RETRY); return; }
      unknown ||= checked.unknown;
      found = checked.active[0];
      if (found) break;
    }
    if (!found) { await closed(unknown ? VERIFY_RETRY : SHOWCASE_UNAVAILABLE); return; }
    owner = found;
  }

  const map = await renderShowcaseMap(ctx, owner.id, guildId, owner.grantId);
  const checked = await verifyVisit(ctx, i.guild, guildId, owner);
  if (!checked) { await closed(VERIFY_RETRY); return; }
  const payload = visitPayload(ctx, owner.id, guildId, owner.grantId, map, checked);
  if (!payload || (rated && !sharedPark(ctx, guildId, owner.id))) { await closed(); return; }
  await i.editReply({ ...payload, content: '', attachments: [] });
}
