import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } from 'discord.js';
import type { AttachmentBuilder, ButtonInteraction, ChatInputCommandInteraction } from 'discord.js';
import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, eq, gt, lt, ne, or } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { withParkImage } from './embeds.js';
import { featuredFor } from './showcase.js';
import { attach, dinoImage } from '../../core/images.js';
import { getSpecies } from '../../data/species/index.js';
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
  if (grantId !== null) ctx.db.insert(shares).values({ guildId, userId, grantId }).onConflictDoNothing().run();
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

/** Walk this server's rated, explicitly shared parks in rating order, then by owner ID. */
export function nextInRing(ctx: Ctx, guildId: string, afterUserId?: string): string | null {
  const current = afterUserId ? sharedPark(ctx, guildId, afterUserId) : undefined;
  const eligible = and(eq(shares.guildId, guildId), gt(parks.parkRating, 0),
    afterUserId ? ne(parks.discordId, afterUserId) : undefined);
  const first = (after?: ReturnType<typeof or>) => sharedParks(ctx).where(and(eligible, after))
    .orderBy(desc(parks.parkRating), asc(parks.discordId)).limit(1).get()?.id;
  if (current) {
    const next = first(or(lt(parks.parkRating, current.rating),
      and(eq(parks.parkRating, current.rating), gt(parks.discordId, current.id))));
    if (next) return next;
  }
  return first() ?? null;
}

export function nextParkRow(ctx: Ctx, guildId: string | null, targetUserId: string): ActionRowBuilder<ButtonBuilder> | null {
  if (!guildId) return null;
  const next = nextInRing(ctx, guildId, targetUserId);
  if (!next) return null;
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
  map: { snapshot: ParkSnapshot; png: Buffer } | null): VisitPayload | null {
  if (!grant || showcaseGrant(ctx, guildId, target) !== grant) return null;
  const user = ctx.db.select({ discordId: parks.discordId, parkName: parks.parkName, motto: parks.motto,
    parkRating: parks.parkRating, featuredDinoId: parks.featuredDinoId }).from(parks).where(eq(parks.discordId, target)).get();
  if (!user) return null;
  const embed = new EmbedBuilder().setColor(0x3ba55c).setTitle(`🏞️ ${user.parkName}`)
    .addFields({ name: 'Park rating', value: (user.parkRating / 100).toFixed(1), inline: true });
  if (user.motto) embed.setDescription(user.motto);
  const next = nextParkRow(ctx, guildId, target);
  const payload: VisitPayload = { embeds: [embed], components: next ? [next] : [] };
  const featured = featuredFor(ctx, user);
  if (featured) {
    const species = getSpecies(featured.speciesId);
    embed.addFields({ name: 'Featured dinosaur', value: featured.name === species.name ? species.name : `${featured.name} · ${species.name}` });
    attach(embed, payload, 'thumbnail', dinoImage(species.id, species.archetype, species.diet));
  }
  const snapshot = buildParkSnapshot(ctx, target, 'showcase');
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
  const payload = visitPayload(ctx, i.user.id, guildId, grant, map);
  if (!payload) {
    await i.deleteReply();
    await i.followUp({ content: 'Showcase sharing changed. Open /park showcase again.', flags: MessageFlags.Ephemeral });
    return;
  }
  payload.embeds[0].setFooter({ text: 'Dino World · Open /park view to start your own park.' });
  await i.editReply({ ...payload, allowedMentions: { parse: [] } });
}

export async function openShowcase(ctx: Ctx, i: ChatInputCommandInteraction | ButtonInteraction, target: string, rated = false) {
  const guildId = i.guildId;
  const activeGrant = () => guildId && (rated ? sharedPark(ctx, guildId, target)?.grantId : showcaseGrant(ctx, guildId, target));
  const grant = activeGrant();
  if (!guildId || !grant) { await i.reply({ content: SHOWCASE_UNAVAILABLE, flags: MessageFlags.Ephemeral }); return; }
  if (i.isButton() && i.customId.startsWith('park:tour:') && i.message.flags?.has(MessageFlags.Ephemeral)) await i.deferUpdate();
  else await i.deferReply({ flags: MessageFlags.Ephemeral });
  const map = await renderShowcaseMap(ctx, target, guildId, grant);
  const payload = visitPayload(ctx, target, guildId, grant, map);
  if (!payload || activeGrant() !== grant) {
    await i.editReply({ content: SHOWCASE_UNAVAILABLE, embeds: [], components: [], attachments: [] });
    return;
  }
  await i.editReply({ ...payload, content: '', attachments: [] });
}
