import { randomUUID } from 'node:crypto';
import { count, eq, ne, or, and, gt, isNull, isNotNull, sql } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import { detachSharedHistory } from '../../core/shared-history.js';
import type { Ctx } from '../../core/context.js';
import type { Rarity } from '../../data/types.js';
import { FOODS, STARTER_FOOD, type FoodId } from '../../data/foods.js';
import { RARITY_LADDER } from '../../data/breeding.js';
import { dayIndex } from '../../core/world.js';
import { getSpecies } from '../../data/species/index.js';
import { recomputeRating } from '../park/rating.js';
import { settleEscapes } from '../park/escapes.js';
import { ENERGY_CAP, DUEL_START_RATING } from '../../data/battle/constants.js';
import { recordSpeciesSeen } from '../../core/species-seen.js';
import { FEED_BATCH_REASON, FEED_REFUND_REASON, readFeedBatch, InsufficientFundsError, ReversalError } from '../../core/economy.js';
import { knownSideEffectFor, UNRECOGNISED_SIDE_EFFECT } from '../../data/tx-reasons.js';
import { deliveryErrorFields, logger } from '../../core/logger.js';

import { ownerTotals, recordOwnerAction } from './history.js';
import { parkControlKey, recordParkRemoval, RESET_MARKER_REASON } from '../park/control-key.js';

export class AdminError extends Error {}

// The tx_log reason adminReset stamps on the zero-delta boundary marker it writes below.
// Exported so the ledger (src/modules/admin/ledger.ts) derives the reset boundary from the
// same literal rather than a second hand-typed copy that could silently drift from this one.
export { RESET_MARKER_REASON } from '../park/control-key.js';

// Where a player's ledger was last cut by a reset — the NEWEST marker row's ID, or 0 when
// they have never been reset. Shared with the ledger view (src/modules/admin/ledger.ts)
// rather than hand-rolled twice, because the same boundary decides what that view MARKS as
// pre-reset and what adminReverse REFUSES to reverse: two copies that drifted would show the
// operator a row as reversible and then refuse it, or worse, quietly pay one the ledger had
// flagged.
//
// The ID and not the timestamp, deliberately. A millisecond can hold more than one row, so a
// strict `createdAt <` comparison leaves a charge stamped in the SAME millisecond as the reset
// on the reversible side of a boundary it actually predates. The marker is the FIRST insert in
// adminReset's transaction and tx_log.id is AUTOINCREMENT (never reused, strictly increasing),
// so the marker's id is above every pre-reset row and below every post-reset one — an exact
// cut with no tie possible, at the same cost.
//
// **This is blind to every reset performed before this feature shipped.** Nothing back-derives
// a marker — the users row carries no trace of a reset (adminReset never touches createdAt,
// which means account CREATION) and tx_log has no other record of one — so a player reset last
// month reads here as never reset, and every charge in their history reads as reversible.
// Deliberately NOT surfaced as a caveat on the ledger itself: a 0 here means "never reset" for
// the overwhelming majority of players and "reset before this shipped" for a handful, and
// nothing can tell those two apart — so a runtime note would print a warning on most ledgers
// about a condition most of them do not have, and an operator stops reading a line that is
// always there. Same lesson the unrecognised-side-effect fallback taught on this very feature.
// It is documented in CLAUDE.md instead, where it is read once.
export function resetBoundaryOf() {
  const log = schema.txLog;
  return sql<number>`coalesce(max(${log.id}) filter (where ${log.reason} = ${RESET_MARKER_REASON}), 0)`;
}

// One row's movement, in words. Shared with the ledger view for the same reason
// sideEffectNoteFor below is: adminReverse's confirmation names what it just moved and the
// ledger names the same thing for the same row, and the two disagreeing is the failure this
// whole feature exists to spare the operator.
//
// A row that moved NOTHING says so rather than rendering a bare 0: every feed and every
// cash-neutral trade writes one, reversing it is inert, and it permanently consumes that row's
// single reversal — so it must never read like an amount an operator can hand back. Food is
// named, never keyed: `meat_basic` is a code identifier, not something to put in front of a
// human, and an id the catalog no longer carries falls back to itself rather than crashing.
export function movementOf(r: typeof schema.txLog.$inferSelect): string {
  if (r.reason === FEED_BATCH_REASON || r.reason === FEED_REFUND_REASON) {
    try {
      const batch = readFeedBatch(r)!;
      const sign = r.reason === FEED_BATCH_REASON ? '-' : '+';
      const totals = (Object.entries(batch.foods) as [FoodId, number][])
        .map(([id, qty]) => `${sign}${qty.toLocaleString('en-US')} ${FOODS[id].name}`).join(', ');
      return `${totals} (${batch.housed} housed, ${batch.stored} stored)`;
    } catch (err) {
      if (!(err instanceof ReversalError)) throw err;
      return 'unreadable Feed All receipt';
    }
  }
  if (movedNothing(r)) return 'no movement';
  const sign = (n: number) => `${n > 0 ? '+' : ''}${n.toLocaleString('en-US')}`;
  if (r.foodId !== null && r.foodDelta !== 0) {
    return `${sign(r.foodDelta)} ${Object.hasOwn(FOODS, r.foodId) ? FOODS[r.foodId as FoodId].name : r.foodId}`;
  }
  const parts: string[] = [];
  if (r.cashDelta) parts.push(`${sign(r.cashDelta)} cash`);
  if (r.shardsDelta) parts.push(`${sign(r.shardsDelta)} shards`);
  return parts.join(' ');
}

// True for exactly the rows movementOf renders as 'no movement' — no cash, no shards, and no
// food quantity. The predicate is what the ledger view hides by default (112 of the live
// table's 173 rows were these, because every feed writes one alongside its food row), and it
// lives HERE, beside the renderer, rather than as a second condition in ledger.ts: a filter
// that disagreed with the text would either hide a row rendering a real figure or list one
// reading 'no movement' under a heading promising the opposite. Never compare against the
// rendered STRING to get this — that is the same mistake knownSideEffectFor exists to prevent,
// and it breaks silently the next time the wording is edited.
export function movedNothing(r: typeof schema.txLog.$inferSelect): boolean {
  if (r.reason === FEED_BATCH_REASON || r.reason === FEED_REFUND_REASON || (r.foodId !== null && r.foodDelta !== 0)) return false;
  return r.cashDelta === 0 && r.shardsDelta === 0;
}

// SQL counterpart to !movedNothing, with the reset marker always visible.
// Compare both predicates across the movement combinations in admin.test.ts.
export function visibleLedgerRow() {
  const t = schema.txLog;
  return or(eq(t.reason, RESET_MARKER_REASON), eq(t.reason, FEED_BATCH_REASON), eq(t.reason, FEED_REFUND_REASON),
    ne(t.cashDelta, 0), ne(t.shardsDelta, 0), and(isNotNull(t.foodId), ne(t.foodDelta, 0)))!;
}

// What the player holds now, in words — read AFTER the reversal commits, so the operator sees
// the balance their click produced rather than the one it started from. The affected food is
// listed only when the reversed row moved food; cash and shards always are, because those are
// the two the operator is about to be asked about if the figure looks wrong.
function holdingsOf(ctx: Ctx, userId: string, foodIds: string[]): string {
  const u = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
  const parts = [
    `${(u?.cash ?? 0).toLocaleString('en-US')} cash`,
    `${(u?.shards ?? 0).toLocaleString('en-US')} shards`,
  ];
  if (foodIds.length) {
    const inventory = ctx.economy.getFoodInventory(userId);
    for (const id of foodIds) {
      if (!Object.hasOwn(FOODS, id)) continue;
      const held = inventory[id as FoodId] ?? 0;
      parts.push(`${held.toLocaleString('en-US')} ${FOODS[id as FoodId].name}`);
    }
  }
  return parts.join(' · ');
}

// A row with no negative movement is a payout — income, a grant, a reversal's own credit —
// never a charge.
function isCharge(r: typeof schema.txLog.$inferSelect): boolean {
  return r.cashDelta < 0 || r.shardsDelta < 0 || r.foodDelta < 0;
}

// The side-effect clause for one ledger row, or '' for none. What a payout suppresses is only
// the UNRECOGNISED FALLBACK, never a genuine entry, and that distinction was learned the
// expensive way: the first version of this rule gated the whole note on isCharge, which reads
// correctly for every reason SIDE_EFFECTS has never heard of and silently killed the one payout
// that IS in the table. `sell` posts positive cash (src/modules/shop/shards.ts), so the most
// consequential note in the whole table — "the dino was destroyed; the cash returning does not
// bring it back" — became unreachable from either surface while tests/tx-reasons.test.ts went on
// asserting it directly and passing. A suite green on a path no surface can reach is exactly the
// failure this feature exists to spare the operator.
//
// So the rule is narrower than "suppress the note for payouts":
//   - a reason WITH a table entry always shows it, payout or charge, `sell` included;
//   - a reason with NO entry shows the fallback only when the row actually took money.
// The second half is what keeps the column readable: without it every ordinary income row would
// read "unrecognised — check manually" and train the operator to skip the column on the one kind
// of row where it matters. Fail CLOSED for money actually taken, never for money paid out.
//
// That second half is now a BACKSTOP and nothing more, which is what it was always for. SIDE_EFFECTS
// answers every reason src/ emits, payouts included — `sell` was never the only non-charge in it
// (`shop-food`'s food row and `feed`'s zero-delta base row are both entries too), and leaving the
// other payouts out left live payout reasons rendering blank, `trade` and `admin:give` among
// them. A blank
// note and "this charge left nothing behind" are indistinguishable to a tired operator, so the fix
// went into the table rather than into this rule, and tests/tx-reasons.test.ts holds the table to
// the live set of reasons. The suppression now only ever fires for a reason nobody has taught it yet.
//
// Shared, for the same reason resetBoundaryOf above is: both surfaces of this feature answer
// for the SAME row, and the ledger view (src/modules/admin/ledger.ts) suppressing the note
// while adminReverse's reply kept printing it is precisely how the two came to disagree — a
// reversed credit replied "Not undone: unrecognised — check manually", re-teaching the
// operator to ignore the column the ledger had just cleaned up. Neither surface may re-derive
// this; both call here.
export function sideEffectNoteFor(r: typeof schema.txLog.$inferSelect): string {
  if (r.reason === FEED_BATCH_REASON) return 'the dinosaurs stay fed';
  if (r.foodId && r.foodDelta > 0) {
    if (r.reason.startsWith('shop-food:')) return 'the cash charge stays on its own ledger row';
    if (r.reason.startsWith('expedition-loot:')) return 'the expedition stays claimed and its other rewards stay in place';
    if (r.reason === 'admin:give') return 'the rest of the grant stays in place';
  }
  return knownSideEffectFor(r.reason) ?? (isCharge(r) ? UNRECOGNISED_SIDE_EFFECT : '');
}

export interface GiveArgs {
  cash?: number; food?: { foodId: FoodId; qty: number }; shards?: number; eggRarity?: Rarity; dinoSpecies?: string;
}

export function requireExistingPark(ctx: Ctx, targetId: string) {
  const park = ctx.db.select({ instance: schema.users.parkInstance }).from(schema.users)
    .where(eq(schema.users.discordId, targetId)).get();
  if (!park) throw new AdminError('This player needs to open their own park first.');
  return park;
}

// Grant resources to a player. Atomic; currency via economy.apply; rating recomputed after.
export function adminGive(ctx: Ctx, targetId: string, args: GiveArgs): void {
  const { cash = 0, food, shards = 0, eggRarity, dinoSpecies } = args;
  if (!cash && !food && !shards && !eggRarity && !dinoSpecies) throw new AdminError('Nothing to give.');
  if (eggRarity && !RARITY_LADDER.includes(eggRarity)) throw new AdminError('Unknown egg rarity.');
  if (food && !Object.hasOwn(FOODS, food.foodId)) throw new AdminError(`Unknown food: ${food.foodId}`);
  if (dinoSpecies) {
    try { getSpecies(dinoSpecies); } catch { throw new AdminError(`Unknown species: ${dinoSpecies}`); }
  }
  ctx.db.transaction(() => {
    requireExistingPark(ctx, targetId);
    const before = ownerTotals(ctx, targetId, 'give');
    if (cash || food || shards) ctx.economy.apply(targetId,
      { cash, shards, foods: food ? { [food.foodId]: food.qty } : {} }, 'admin:give', ctx.now());
    if (eggRarity) ctx.db.insert(schema.eggs).values({
      userId: targetId, rarity: eggRarity, speciesId: null, source: 'admin', obtainedAt: ctx.now(),
    }).run();
    if (dinoSpecies) {
      ctx.db.insert(schema.dinos).values({
        userId: targetId, lotId: null, speciesId: dinoSpecies, hunger: 100, lastFedAt: ctx.now(), hatchedAt: ctx.now(),
      }).run();
      recordSpeciesSeen(ctx, targetId, dinoSpecies);
    }
    recomputeRating(ctx, targetId);
    recordOwnerAction(ctx, targetId, 'give', {}, before);
  }, { behavior: 'immediate' });
}

// Reset a player to a fresh start: delete their content, restore new-player defaults. One transaction.
export function adminReset(ctx: Ctx, targetId: string, issuedAt = ctx.now()): void {
  ctx.db.transaction((tx) => {
    // A zero-delta boundary marker, not a charge — this is what lets the ledger
    // (src/modules/admin/ledger.ts) tell a pre-reset charge from a post-reset one. It has
    // to be a tx_log row and not, say, users.createdAt (which this function never touches —
    // that column means account CREATION, and stamping it here would corrupt that meaning)
    // because tx_log has no other reader that can see "a reset happened here." It has to be
    // written in THIS transaction, not after it: a rolled-back reset must leave no marker,
    // the same guarantee every other row this function deletes or rewrites already gets.
    const before = ownerTotals(ctx, targetId, 'reset');
    // Only reset clears this cosmetic. Keep its read local to this operation.
    const u = schema.users;
    const resetState = ctx.db.select({
      tier: u.landmarkTier, squad: u.duelSquad, shop: u.lastShopCreditDay, collection: u.lastCollectionCreditDay,
    }).from(u).where(eq(u.discordId, targetId)).get()!;
    before['Landmark tier'] = resetState.tier;
    before['Saved duel picks'] = resetState.squad.length;
    // Match daily/action-credit. Paused Daily ignores both markers.
    if (ctx.config.modules.daily) {
      const today = dayIndex(ctx.now());
      before['Shop credit lock'] = Number(resetState.shop !== null && resetState.shop >= today);
      before['Collection credit lock'] = Number(resetState.collection !== null && resetState.collection >= today);
    }
    // Deleting the trade rows below IS the unlock, including for the counterparty: escrow is
    // derived from pending trades (src/core/locks.ts), never stored on the dino/egg. When
    // targetId is the recipient (toUser) the offer belongs to a different player, and their
    // items free up the moment the row is gone.
    ctx.db.delete(schema.parkTourShares).where(eq(schema.parkTourShares.userId, targetId)).run();
    ctx.db.delete(schema.dinos).where(eq(schema.dinos.userId, targetId)).run();
    ctx.db.delete(schema.eggs).where(eq(schema.eggs.userId, targetId)).run();
    ctx.db.delete(schema.hatchReceipts).where(eq(schema.hatchReceipts.userId, targetId)).run();
    ctx.db.update(schema.txLog).set({ spliceResult: null })
      .where(and(eq(schema.txLog.userId, targetId), isNotNull(schema.txLog.spliceResult))).run();
    ctx.db.delete(schema.lots).where(eq(schema.lots.userId, targetId)).run();
    ctx.db.delete(schema.expeditions).where(eq(schema.expeditions.userId, targetId)).run();
    ctx.db.delete(schema.timers).where(eq(schema.timers.userId, targetId)).run();
    detachSharedHistory(tx, targetId, ctx.now(), 'reset');
    ctx.db.delete(schema.battleProgress).where(eq(schema.battleProgress.userId, targetId)).run();
    // Same reasoning as trades: a pending breeding IS a parent lock (src/core/locks.ts),
    // and the dinos it names were just deleted. Leaving the row behind holds a Gene Lab
    // slot busy forever and leaves a claimable pairing whose parents no longer exist.
    ctx.db.delete(schema.breedings).where(eq(schema.breedings.userId, targetId)).run();
    // Same rule the breedings fix above already learned: reset must delete from every
    // table the daily-loop feature reads, not just the player's own dinos/eggs — a
    // stray daily_quests/user_stats/achievement_claims row would otherwise survive a
    // reset and resurface against a "fresh" account.
    ctx.db.delete(schema.userStats).where(eq(schema.userStats.userId, targetId)).run();
    ctx.db.delete(schema.questChestDates).where(eq(schema.questChestDates.userId, targetId)).run();
    ctx.db.delete(schema.dailyQuests).where(eq(schema.dailyQuests.userId, targetId)).run();
    ctx.db.delete(schema.achievementClaims).where(eq(schema.achievementClaims.userId, targetId)).run();
    // Same rule again, and it bites harder here: these tables span EVERY season, not just
    // the current one, so a scoped delete would leave a wiped account holding badges. That
    // destroys the badge collection, which is the correct reading of a reset and is worth
    // stating out loud — badgeAt is otherwise the one value in this feature nothing else
    // can ever clear.
    ctx.db.delete(schema.seasonProgress).where(eq(schema.seasonProgress.userId, targetId)).run();
    ctx.db.delete(schema.seasonClaims).where(eq(schema.seasonClaims.userId, targetId)).run();
    // Same rule again: reset must delete from every table the feature reads. A surviving
    // attraction or milestone claim would leave a "fresh" account holding paid-for
    // catalog progress and pre-claimed milestones it never re-earned.
    ctx.db.delete(schema.attractions).where(eq(schema.attractions.userId, targetId)).run();
    ctx.db.delete(schema.attendanceClaims).where(eq(schema.attendanceClaims.userId, targetId)).run();
    // Reset park alerts. New-offer DM limits follow the Discord account across progress resets.
    ctx.db.delete(schema.alertsSent).where(and(
      eq(schema.alertsSent.userId, targetId), ne(schema.alertsSent.kind, 'trade_offer'),
    )).run();
    // Same rule again: reset must delete from every table the feature reads. A
    // surviving species_seen row would leave a "fresh" account with a partly complete
    // dex. Unlike alertsEnabled below, this is progress, not communication consent.
    ctx.db.delete(schema.speciesSeen).where(eq(schema.speciesSeen.userId, targetId)).run();
    // Shared rows have already become personal results for the other player.
    // Clear only this park’s own snapshots. SQLite can reuse row ids after
    // a delete, so a surviving duel_squad could silently field dinos this account
    // hatches next — the same argument the featuredDinoId comment makes.
    ctx.db.delete(schema.personalOfferUsage).where(eq(schema.personalOfferUsage.userId, targetId)).run();
    ctx.db.delete(schema.personalDuelResults).where(eq(schema.personalDuelResults.userId, targetId)).run();
    // alertsEnabled is deliberately NOT reset. Every other column here is progress or a
    // cosmetic default; this one is communication consent. Restoring it would start
    // DMing a player who explicitly opted out.
    // landmarkTier is progress (a prestige cosmetic the player paid for), not communication
    // consent, so it IS reset.
    // motto and featuredDinoId are cosmetic defaults like parkName, so they reset too. The
    // featured id matters more than it looks: featuredFor already resolves a dangling id to
    // null, but SQLite reuses row ids after a delete, so a stale id surviving a reset can be
    // re-hit by the account's next hatch and silently feature a dino nobody chose.
    ctx.db.update(schema.users).set({
      foodOrdersAfter: null, hubOpenedAt: null, hubVerifiedAt: null,
      cash: 500, shards: 0, parkRating: 0, ratingHighWater: 0, parkName: 'New Park',
      shardsWindowStart: 0, shardsWindowEarned: 0, lastCollectAt: ctx.now(), lastShopCreditDay: null, lastCollectionCreditDay: null,
      pendingParkCash: 0, incomeSettledAt: null, incomeWindowStart: null, legacyIncomeUntil: null,
      energy: ENERGY_CAP, energyUpdatedAt: ctx.now(),
      questStreak: 0, questStreakBest: 0, questChestDays: 0, lastQuestClaimAt: 0, landmarkTier: 0,
      motto: '', featuredDinoId: null,
      duelRating: DUEL_START_RATING, duelSquad: [], duelInstance: randomUUID(),
      attendanceHighWater: 0,
      // Same rule ratingHighWater already follows: this is the one path that makes the
      // computed legacyPoints total DROP (species_seen, achievement_claims and
      // battle_progress are all deleted above), and legacyRank resolves against
      // max(stored, computed) specifically so a drop can never demote a rank a player
      // actually earned (src/modules/park/ranks.ts). Leaving legacyRankBest un-reset here
      // is the one case where that safety net fires against its own purpose: a wiped
      // account would keep showing its pre-reset rank on /park view and /dex list forever
      // while /top legacy correctly shows it at 0.
      legacyRankBest: 0,
    }).where(eq(schema.users.discordId, targetId)).run();
    ctx.db.delete(schema.foodInventory).where(eq(schema.foodInventory.userId, targetId)).run();
    for (const [foodId, qty] of Object.entries(STARTER_FOOD)) {
      ctx.db.insert(schema.foodInventory).values({ userId: targetId, foodId, qty }).run();
    }
    // Stamp the applied reset after the last rebuild write. The interaction
    // may have been queued long before the transaction ran.
    ctx.db.insert(schema.txLog).values({
      userId: targetId, cashDelta: 0, shardsDelta: 0, reason: RESET_MARKER_REASON, createdAt: ctx.now(),
    }).run();
    recordOwnerAction(ctx, targetId, 'reset', {}, before);
    const applied = recordParkRemoval(ctx, issuedAt, targetId);
    ctx.db.update(u).set({
      eggRetiredThrough: sql`max(coalesce(${u.eggRetiredThrough}, 0), coalesce(${u.eggOrdersAfter}, 0), coalesce(${u.digClaimThrough}, 0), ${applied})`,
      eggOrdersAfter: null, eggReviewThrough: null, digReviewThrough: null, digClaimThrough: null, digClaimPending: false,
    }).where(eq(u.discordId, targetId)).run();
  }, { behavior: 'immediate' });
}

const HOUR_MS = 3_600_000;

// Advance a player's clock by shifting their time-bearing columns backward, so the lazy
// income/hunger/escape/incubation/expedition math sees `hours` of elapsed time. Returns the
// number of dinos that escaped as a result.
export function adminFastForward(ctx: Ctx, targetId: string, hours: number, practiceAt = ctx.now()): number {
  if (hours < 1 || hours > 720) throw new AdminError('hours must be between 1 and 720.');
  const shift = hours * HOUR_MS;
  const result = ctx.db.transaction(() => {
    requireExistingPark(ctx, targetId);
    // SQLite counts updated rows even for NULL - shift. Capture which
    // optional clocks actually exist before settlement stamps new escapes.
    const u = schema.users;
    const parkClocks = ctx.db.select({
      'Collection clocks shifted': count(u.lastCollectAt),
      'Shard windows shifted': count(u.shardsWindowStart),
      'Energy clocks shifted': count(u.energyUpdatedAt),
      'Income settlements shifted': count(u.incomeSettledAt),
      'Legacy deadlines shifted': count(u.legacyIncomeUntil),
      'Income windows shifted': count(u.incomeWindowStart),
    }).from(u).where(eq(u.discordId, targetId)).get()!;
    const previousEscapes = ctx.db.select({ n: count(schema.dinos.escapedAt) }).from(schema.dinos)
      .where(eq(schema.dinos.userId, targetId)).get()!.n;
    const hatchDeadlines = ctx.db.select({ n: count(schema.eggs.hatchesAt) }).from(schema.eggs)
      .where(and(eq(schema.eggs.userId, targetId), isNotNull(schema.eggs.incubationStartedAt))).get()!.n;
    ctx.db.update(schema.users).set({
      // Advancing shared results can move them outside an open card's replay window.
      duelInstance: randomUUID(),
      // Verify the shifted deadline only after the outer clock change commits.
      digClaimPending: true,
      lastCollectAt: sql`${schema.users.lastCollectAt} - ${shift}`,
      incomeSettledAt: sql`${schema.users.incomeSettledAt} - ${shift}`,
      legacyIncomeUntil: sql`${schema.users.legacyIncomeUntil} - ${shift}`,
      incomeWindowStart: sql`${schema.users.incomeWindowStart} - ${shift}`,
      shardsWindowStart: sql`${schema.users.shardsWindowStart} - ${shift}`,
      energyUpdatedAt: sql`${schema.users.energyUpdatedAt} - ${shift}`,
    }).where(eq(schema.users.discordId, targetId)).run();
    // lastQuestClaimAt cannot ride the combined shift above: 0 is its "never claimed"
    // sentinel, and an unguarded shift would drive it negative and invent a claim
    // history for a player who has never claimed a quest.
    // species_seen.first_at_ms is deliberately NOT shifted. It is a historical record with
    // no timer semantics — nothing reads it to decide whether something is due — so
    // shifting it would only misdate a discovery. That test — "does anything read this to
    // decide whether something is due?" — is what separates every column shifted here from
    // every column left alone.
    // users.landmark_tier is deliberately NOT touched: the landmark ladder carries no timer
    // semantics, so there is nothing for a clock shift to move.
    // attractions.built_at_ms and users.attendance_high_water are deliberately NOT touched
    // either: built_at_ms is history (same reasoning as species_seen.first_at_ms above —
    // nothing reads it to decide whether something is due), and attendance_high_water is a
    // balance, not a timer. If a build cooldown is ever added to attractions, THAT column
    // must shift; this one still shouldn't.
    // daily_quests.dayKey is deliberately NOT shifted: fast-forward cannot move the UTC
    // calendar, so today's board stays today's. Shifting the claim anchor is what lets a
    // streak gap or continuation be simulated.
    // season_progress/season_claims are deliberately NOT touched, for the same reason:
    // seasonIndex derives from the UTC calendar, which fast-forward cannot move. There is
    // no season streak, so there is no claim anchor worth shifting either.
    const questClock = ctx.db.update(schema.users)
      .set({ lastQuestClaimAt: sql`${schema.users.lastQuestClaimAt} - ${shift}` })
      .where(and(eq(schema.users.discordId, targetId), gt(schema.users.lastQuestClaimAt, 0))).run();
    // escapedAt rides along with lastFedAt: accruedIncome clamps a dino's accrual
    // window at its stamped escapedAt, and shifting lastCollectAt/lastFedAt without
    // it pulls that stamped instant back INSIDE the window, letting an already-settled,
    // already-paid escaped dino resume earning. SQL NULL arithmetic keeps a
    // never-escaped dino's NULL exactly NULL, so this is safe to apply unconditionally
    // alongside lastFedAt rather than needing its own escapedAt IS NOT NULL filter.
    const dinos = ctx.db.update(schema.dinos).set({
      lastFedAt: sql`${schema.dinos.lastFedAt} - ${shift}`,
      escapedAt: sql`${schema.dinos.escapedAt} - ${shift}`,
    }).where(eq(schema.dinos.userId, targetId)).run();
    const eggs = ctx.db.update(schema.eggs).set({
      incubationStartedAt: sql`${schema.eggs.incubationStartedAt} - ${shift}`,
      hatchesAt: sql`${schema.eggs.hatchesAt} - ${shift}`,
    }).where(and(eq(schema.eggs.userId, targetId), isNotNull(schema.eggs.incubationStartedAt))).run();
    const expeditions = ctx.db.update(schema.expeditions).set({
      departedAt: sql`${schema.expeditions.departedAt} - ${shift}`,
      returnsAt: sql`${schema.expeditions.returnsAt} - ${shift}`,
    }).where(eq(schema.expeditions.userId, targetId)).run();
    const timers = ctx.db.update(schema.timers).set({ firesAt: sql`${schema.timers.firesAt} - ${shift}` })
      .where(and(eq(schema.timers.userId, targetId), isNull(schema.timers.handledAt))).run();
    // breedings.readyAt is a live timer — claimBreeding rejects while readyAt > now — and
    // the scheduler row that ANNOUNCES the pairing is shifted just above. Leaving this
    // unshifted therefore delivered the "breeding ready" notification while /breed claim
    // still refused it, which is what made a fast-forwarded pairing look stuck. startedAt
    // rides along so the pairing's own duration stays consistent with its ready time.
    // Claimed rows are history rather than timers and are left alone.
    const breedings = ctx.db.update(schema.breedings).set({
      startedAt: sql`${schema.breedings.startedAt} - ${shift}`,
      readyAt: sql`${schema.breedings.readyAt} - ${shift}`,
    }).where(and(eq(schema.breedings.userId, targetId), isNull(schema.breedings.claimedAt))).run();
    // trades.createdAt anchors the 24h expiry, and locksFor evaluates that at READ time, so
    // shifting it is what actually releases escrow — nothing sweeps. Pending rows only: a
    // resolved trade is history, and its resolvedAt would have to move in lockstep to stay
    // coherent. One accepted consequence of that scoping: createTrade's daily cap counts
    // rows by createdAt regardless of status, so completed trades still count against the
    // cap after a fast-forward. Expiry and escrow are what this tool is for; adminReset is
    // the way to clear a spent cap.
    // Two-sided like the duel log below — shifting a trade the target is party to also moves
    // it for the counterparty, which is correct: expiry is a property of the trade, not of
    // one side of it.
    const offers = ctx.db.update(schema.trades).set({ createdAt: sql`${schema.trades.createdAt} - ${shift}` })
      .where(and(eq(schema.trades.status, 'pending'),
        or(eq(schema.trades.fromUser, targetId), eq(schema.trades.toUser, targetId)))).run();
    // Ranked history and temporary practice timers both gate the ordered pair.
    // Advance either side exactly as shown by the private preview.
    const practice = schema.practiceCooldowns;
    const shifted = ctx.db.update(practice).set({ until: sql`${practice.until} - ${shift}` })
      .where(and(gt(practice.until, practiceAt),
        or(eq(practice.challengerId, targetId), eq(practice.defenderId, targetId)))).run();
    const matches = ctx.db.update(schema.duels).set({ createdAt: sql`${schema.duels.createdAt} - ${shift}` })
      .where(or(eq(schema.duels.challengerId, targetId), eq(schema.duels.defenderId, targetId))).run();
    const escaped = settleEscapes(ctx, targetId).length;
    recordOwnerAction(ctx, targetId, 'fast-forward', {
      'Hours advanced': hours, 'Quest claim clocks shifted': questClock.changes,
      ...parkClocks, 'Previous escapes shifted': previousEscapes, 'Hatch deadlines shifted': hatchDeadlines,
      'Dinosaur clocks': dinos.changes, 'Incubations': eggs.changes,
      'Expeditions': expeditions.changes, 'Timers': timers.changes, 'Pairings': breedings.changes,
      'Pending offers shifted': offers.changes,
      'Practice timers shifted': shifted.changes, 'Duel times shifted': matches.changes, 'Escapes settled': escaped,
    });
    return escaped;
  }, { behavior: 'immediate' });
  finishDigClockChange(ctx, targetId);
  return result;
}

// The command wraps adminFastForward in a second transaction. A worker
// racing the post-commit stamp can safely complete it inside a slash claim.
export function finishDigClockChange(ctx: Ctx, targetId: string) {
  if (ctx.db.$client.inTransaction) return;
  try {
    ctx.db.transaction(() => {
      const u = schema.users;
      ctx.db.update(u).set({ digClaimPending: false, digClaimThrough: sql`max(coalesce(${u.digClaimThrough}, 0), ${ctx.now()})` })
        .where(and(eq(u.discordId, targetId), eq(u.digClaimPending, true))).run();
    }, { behavior: 'immediate' });
  } catch {
    // The acceleration committed. The next slash claim can finish the check.
    logger.warn('Expedition claim clock verification delayed');
  }
}

// The operator's free-text reason, capped before it is stored. /admin ledger renders the note
// into an embed DESCRIPTION, and Discord caps a description at 4096 characters — ten notes at
// full length on one page would overflow that budget and turn the whole ledger reply into a
// rejected request. The command option carries the same cap so the operator is stopped while
// typing rather than silently truncated afterwards.
export const NOTE_MAX = 200;

// Names the gap rather than reporting a bare failure. Reversing a CREDIT takes the money back
// — the only way a balance falls outside normal play — so a player who has already spent it
// cannot pay, and "insufficient cash" alone leaves the operator unable to tell whether they
// are 5 short or 5,000,000 short. Read AFTER the reversal transaction rolled back, so these
// balances are the untouched ones.
function shortfallOf(ctx: Ctx, row: typeof schema.txLog.$inferSelect, e: InsufficientFundsError): string {
  if (e.foodId) {
    const held = ctx.economy.getFoodInventory(row.userId)[e.foodId] ?? 0;
    return `the player holds ${held} ${FOODS[e.foodId].name} and the reversal needs `
      + `${row.foodDelta} — ${row.foodDelta - held} short.`;
  }
  const u = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, row.userId)).get();
  const needed = e.wallet === 'cash' ? row.cashDelta : row.shardsDelta;
  const held = (e.wallet === 'cash' ? u?.cash : u?.shards) ?? 0;
  return `the player holds ${held} ${e.wallet} and the reversal needs ${needed} — ${needed - held} short.`;
}

export interface ReversalOutcome {
  /** The row that was reversed — named back to the operator so a mistyped id is visible. */
  txId: number;
  /** What the compensating row actually moved, in words. */
  moved: string;
  /** What the player holds now, read after the commit. */
  balance: string;
  sideEffect: string;
  notified: boolean;
}

function reversalTarget(ctx: Ctx, targetId: string, txId: number) {
  const row = ctx.db.select().from(schema.txLog).where(eq(schema.txLog.id, txId)).get();
  if (!row) throw new AdminError(`No transaction #${txId}.`);
  if (row.userId !== targetId) throw new AdminError(`#${txId} belongs to a different player.`);
  // A marker moved no money, so reversing it is economically inert — but it would mint a
  // nonsense "reverses #<marker>" row into the very ledger this feature exists to make
  // readable, and EconomyService.reverse would accept it: its guards know nothing about
  // markers. The refusal lives HERE rather than in core because a reset marker is an admin
  // concept, and core has no business knowing the reason string this module stamps.
  if (row.reason === RESET_MARKER_REASON) {
    throw new AdminError(`#${txId} marks an account reset, not a charge — there is nothing to reverse.`);
  }
  // A malformed reversal must still block a second refund. Do not name a
  // different park's receipt in either the preview or the confirmation.
  const foreign = ctx.db.select({ id: schema.txLog.id }).from(schema.txLog)
    .where(and(eq(schema.txLog.reversesId, txId), ne(schema.txLog.userId, targetId))).get();
  if (foreign) throw new AdminError('Inconsistent reversal link. Check the ledger before retrying.');
  const { resetBoundary } = ctx.db.select({ resetBoundary: resetBoundaryOf() }).from(schema.txLog)
    .where(eq(schema.txLog.userId, targetId)).get()!;
  // adminReset clears every per-player table except this one and restores new-player defaults,
  // so a charge from before that line names money this account has nothing left to show for.
  // Crediting it back would pay a fresh start for a park that was already erased. Compared on
  // the ledger ID, exactly as the ledger view compares it — see resetBoundaryOf for why the
  // timestamp is the wrong key and for what this cannot see.
  if (row.id < resetBoundary) {
    throw new AdminError(`#${txId} predates this player’s reset and cannot be reversed.`);
  }
  return row;
}

type LedgerRow = typeof schema.txLog.$inferSelect;
export interface ReversalQuote {
  key: string;
  reducesFood: boolean;
  moved: string;
  sideEffect: string;
}

function reversalKey(ctx: Ctx, row: LedgerRow): string {
  const park = parkControlKey(ctx, row.userId);
  if (!park) throw new AdminError('This park no longer exists.');
  return JSON.stringify([park, row.id, row.userId, row.reason, row.cashDelta, row.shardsDelta,
    row.foodId, row.foodDelta, row.feedBatch, row.reversesId]);
}

// Read only. The economy service still owns all balance checks and posting.
export function quoteReversal(ctx: Ctx, targetId: string, txId: number): ReversalQuote {
  return ctx.db.transaction(() => {
    const row = reversalTarget(ctx, targetId, txId);
    if (row.reversesId !== null) throw new AdminError('A reversal cannot itself be reversed.');
    const prior = ctx.db.select({ id: schema.txLog.id }).from(schema.txLog)
      .where(eq(schema.txLog.reversesId, txId)).get();
    if (prior) throw new AdminError(`#${txId} was already reversed by #${prior.id}.`);
    let batch;
    try { batch = readFeedBatch(row); }
    catch (error) {
      if (error instanceof ReversalError) throw new AdminError(error.message);
      throw error;
    }
    const moved = movementOf({ ...row, reason: batch ? FEED_REFUND_REASON : 'reverse',
      cashDelta: -row.cashDelta, shardsDelta: -row.shardsDelta, foodDelta: -row.foodDelta });
    return { key: reversalKey(ctx, row), moved, reducesFood: row.foodDelta > 0, sideEffect: sideEffectNoteFor(row) };
  });
}

// The owner confirms a named player and a single ledger row. Recheck both inside
// the write transaction, including the park lifetime and the exact movement.
//
// Reversal is SYMMETRIC and deliberately unguarded in that direction: reversing a credit takes
// cash back, which is the only path by which a balance decreases outside normal play. Money is
// all it moves — whatever the charge bought is still there, which is what the returned
// side-effect note exists to say out loud.
export function adminReverse(
  ctx: Ctx, targetId: string, txId: number, note?: string,
  preview?: { quote: ReversalQuote; expired: () => boolean },
): ReversalOutcome {
  // Interior whitespace is COLLAPSED, not merely trimmed at the ends. The ledger renders one
  // row per line, so a note carrying a newline would inject a line of the operator's own text
  // into the middle of the embed, indistinguishable from a real ledger row. Collapsing runs
  // before the cap, so what is stored is what the cap governs.
  const trimmed = note?.replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX) || undefined;

  const { row, applied } = ctx.db.transaction(() => {
    const row = reversalTarget(ctx, targetId, txId);
    if (preview) {
      if (preview.expired()) throw new AdminError('Preview expired. Run /admin reverse again.');
      if (preview.quote.key !== reversalKey(ctx, row)) {
        throw new AdminError('This transaction changed. Run /admin reverse again.');
      }
    }
    const before = ownerTotals(ctx, targetId, 'reverse');
    let reversalId: number;
    try {
      ({ reversalId } = ctx.economy.reverse(txId, ctx.now(), trimmed));
    } catch (e) {
      if (e instanceof ReversalError) throw new AdminError(e.message);
      if (e instanceof InsufficientFundsError) {
        throw new AdminError(`Cannot reverse #${txId}: ${shortfallOf(ctx, row, e)}`);
      }
      throw e;
    }

    // Read back rather than re-derived from the target's own deltas. The compensating row is the
    // record of what was actually applied, and quoting anything else to the operator is a second
    // derivation that can disagree with the ledger they are about to open. Its id came from the
    // same transaction, so a miss here is an invariant failure.
    const applied = ctx.db.select().from(schema.txLog).where(eq(schema.txLog.id, reversalId)).get();
    if (!applied) throw new Error(`Reversal #${reversalId} committed but could not be read back.`);
    if (preview && (preview.expired() || movementOf(applied) !== preview.quote.moved)) {
      throw new AdminError('The preview expired or changed. No adjustment made. Run /admin reverse again.');
    }
    recordOwnerAction(ctx, targetId, 'reverse', { 'Original transaction': txId, 'Reversal transaction': applied.id }, before);
    return { row, applied };
  }, { behavior: 'immediate' });

  // AFTER the commit, never inside it: an unreachable player must not roll back a completed
  // reversal, which is why the send is fired rather than awaited. The rejection is LOGGED and
  // not discarded — the operator has already been told the note was queued, and a delivery
  // that fails leaving no trace anywhere is a claim nobody can go back and check.
  let notified = false;
  if (trimmed) {
    notified = true;
    void ctx.notify(targetId, null, `🧾 A transaction was reversed by an operator: ${trimmed}`)
      .catch((err: unknown) => logger.warn({ operation: 'admin.reverse', ...deliveryErrorFields(err) }, 'reversal note could not be delivered'));
  }
  // Exactly what the ledger view prints for the same row — one helper, never a second
  // derivation. Empty only when the table has no entry AND the row took no money; the caller
  // drops the clause entirely in that case.
  //
  // `txId`, `moved` and `balance` are the operator's last chance to catch a mistyped id. The
  // redundant `user` option cannot: a transposed digit that still lands on a row belonging to
  // the RIGHT player passes every guard above, and reversing a payout by mistake claws cash
  // OUT of them. Naming the row, the amount and the resulting balance is what makes that
  // visible in the moment rather than in a support ticket a week later.
  const batch = readFeedBatch(applied);
  const foodIds = batch ? Object.keys(batch.foods) : applied.foodId ? [applied.foodId] : [];
  return {
    txId: row.id,
    moved: movementOf(applied),
    balance: holdingsOf(ctx, targetId, foodIds),
    sideEffect: sideEffectNoteFor(row),
    notified,
  };
}
