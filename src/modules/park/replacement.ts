import { createHash } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { FACILITIES } from '../../data/facilities.js';
import { PADDOCKS } from '../../data/paddocks.js';
import { lotSlots, nextLotSlot } from '../../data/progression.js';
import { parkControlKey } from './control-key.js';

export class ReplacementError extends Error {}

export function replacementOptions(ctx: Ctx, owner: string, kind: string) {
  if (!Object.hasOwn(FACILITIES, kind)) return;
  const user = ctx.db.select({ best: schema.users.ratingHighWater }).from(schema.users)
    .where(eq(schema.users.discordId, owner)).get();
  if (!user || nextLotSlot(user.best)) return;
  const lots = ctx.db.select().from(schema.lots).where(eq(schema.lots.userId, owner)).all();
  if (lots.length !== lotSlots(user.best) || lots.some(lot => lot.kind === kind)) return;
  // Escaped dinosaurs keep their housing reference until rescue or reassignment.
  const paddocks = lots.filter(lot => lot.type === 'paddock' && Object.hasOwn(PADDOCKS, lot.kind));
  const residents = ctx.db.selectDistinct({ lot: schema.dinos.lotId }).from(schema.dinos)
    .where(inArray(schema.dinos.lotId, paddocks.map(lot => lot.id))).all();
  const occupied = new Set(residents.map(row => row.lot));
  const empty = paddocks.filter(lot => !occupied.has(lot.id));
  return { facility: FACILITIES[kind], lots, empty };
}

export function replacementQuote(ctx: Ctx, owner: string, kind: string, lotId: number) {
  const options = replacementOptions(ctx, owner, kind);
  const source = options?.empty.find(lot => lot.id === lotId);
  if (!options || !source) throw new ReplacementError('That replacement is no longer available. Check your Lots tab before choosing again.');
  if (!Array.isArray(source.decor) || !source.decor.every(item => typeof item === 'string')) {
    throw new ReplacementError('This paddock has an unidentified decoration. Choose another paddock or ask the bot owner for help.');
  }
  const lastOfKind = options.lots.filter(lot => lot.kind === source.kind).length === 1;
  const facility = options.facility;
  const key = createHash('sha256').update(JSON.stringify([
    parkControlKey(ctx, owner), source.id, source.kind, source.level, source.decor, facility.kind, facility.buildCost, lastOfKind,
  ])).digest('base64url').slice(0, 22);
  return { source, facility, lastOfKind, key };
}
