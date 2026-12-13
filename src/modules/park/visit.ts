import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import type { AttachmentBuilder, EmbedBuilder } from 'discord.js';
import { and, asc, desc, eq, gt, lt, ne, or } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { settleEscapes } from './escapes.js';
import { dashboardPayload, withParkImage, type VisitMode } from './embeds.js';
import { buildParkSnapshot } from './snapshot.js';
import { renderPark } from '../../core/render/client.js';
import { toClockDinos, needsAttentionCount } from './service.js';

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

/**
 * Somebody else's park, read-only — the Park tab, rendered with `visit: true`. Null when
 * they have no park row at all.
 *
 * Renders via dashboardPayload directly rather than hand-building a payload, because
 * `visit: true` already resolves both things that must happen here: it suppresses
 * park:collect at the source (that button carries no user id, so a viewer clicking it
 * would collect the CLICKER's income from a message about another player) while still
 * minting the tab row under the `park:directtab:<targetUserId>:<tab>` family, so a visitor can
 * navigate to the other three tabs. The old hand-built `components: []` dropped both —
 * correctly for Collect, silently wrong for the tab row.
 *
 * Settles the TARGET's escapes, which is what makes the rendered park accurate. It writes
 * nothing for the viewer — no getOrCreateUser, no row minted for a passer-by.
 */
export async function visitPayload(ctx: Ctx, targetUserId: string, guildId: string | null = null, visit: VisitMode = true): Promise<VisitPayload | null> {
  const exists = ctx.db.select().from(schema.users)
    .where(eq(schema.users.discordId, targetUserId)).get();
  if (!exists) return null;
  settleEscapes(ctx, targetUserId);
  const { clockDinos, user, dinos } = toClockDinos(ctx, targetUserId);
  const nowMs = ctx.now();
  const escaped = dinos.filter((d) => d.escapedAt !== null).length;
  // needsAttentionCount is the SAME shared computation renderTab's Park tab (and /park
  // view's own execute path) use — see its doc comment in service.ts — not a second copy,
  // so a visited card's attention marker reads the same number whether it was reached via
  // park:tour or park:directtab:<target>:park. They disagreed before this (this function
  // counted escaped dinos only), which is the same two-copies-drifting defect class this
  // repo already paid a fix round for once elsewhere.
  const attention = escaped + needsAttentionCount(clockDinos, nowMs);
  const built = dashboardPayload(user, 0, {
    motto: user.motto, now: nowMs, dinoCount: dinos.length,
    attention, visit,
  });
  // components come straight from the builder now: `visit: true` suppresses park:collect
  // at the source rather than filtering it out here, and the tab row must survive so a
  // visitor can navigate. The old hand-built `components: []` would strip both.
  const payload: VisitPayload = { embeds: built.embeds, components: built.components };
  if (built.files) payload.files = built.files;
  const next = nextParkRow(ctx, guildId, targetUserId);
  if (next) payload.components.push(next);
  let png: Buffer | undefined;
  try { png = await renderPark(buildParkSnapshot(ctx, targetUserId)); } catch { png = undefined; }
  return png ? withParkImage(payload, png) : payload;
}
