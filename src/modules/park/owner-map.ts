import type { AttachmentBuilder, EmbedBuilder } from 'discord.js';
import type { Ctx } from '../../core/context.js';
import { renderPark } from '../../core/render/client.js';
import { buildParkSnapshot, describeGrounds, type ParkSnapshot } from './snapshot.js';
import { withParkImage } from './embeds.js';

// Used by the private dashboard and park help. Visitors use the separate showcase snapshot.
export async function withOwnerMap<T extends { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] }>(
  ctx: Ctx, ownerId: string, payload: T, source: 'owner' | 'help' = 'owner',
) {
  let snapshot: ParkSnapshot;
  try { snapshot = buildParkSnapshot(ctx, ownerId, source); }
  catch { return payload; } // Help also works for readers without a park.

  let png: Buffer;
  try { png = await renderPark(snapshot); }
  catch {
    payload.embeds[0].addFields({ name: 'Park grounds', value: describeGrounds(snapshot) });
    return payload;
  }
  return withParkImage(payload, png, describeGrounds(snapshot));
}
