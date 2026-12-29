import type { AttachmentBuilder, EmbedBuilder } from 'discord.js';
import type { Ctx } from '../../core/context.js';
import { renderPark } from '../../core/render/client.js';
import { buildParkSnapshot, describeGrounds, type ParkSnapshot } from './snapshot.js';
import { withParkImage } from './embeds.js';

// Used by the private dashboard and park help. Visitors use the separate showcase snapshot.
export function captureOwnerMap(ctx: Ctx, ownerId: string, source: 'owner' | 'help' = 'owner'): ParkSnapshot | undefined {
  try { return buildParkSnapshot(ctx, ownerId, source); }
  catch { return undefined; } // Help also works for readers without a park.
}

type OwnerPayload = { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] };

export function withOwnerMap<T extends OwnerPayload>(ctx: Ctx, ownerId: string, payload: T, source: 'owner' | 'help' = 'owner') {
  return renderOwnerMap(captureOwnerMap(ctx, ownerId, source), payload);
}

export async function renderOwnerMap<T extends OwnerPayload>(snapshot: ParkSnapshot | undefined, payload: T) {
  if (!snapshot) return payload;
  let png: Buffer;
  try { png = await renderPark(snapshot); }
  catch {
    payload.embeds[0].addFields({ name: 'Park grounds', value: describeGrounds(snapshot) });
    return payload;
  }
  return withParkImage(payload, png, describeGrounds(snapshot));
}
