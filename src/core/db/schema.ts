import { sqliteTable, text, integer, real, primaryKey, check, uniqueIndex, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import type { SeasonRung } from '../../data/seasons.js';
import type { QuestDef } from '../../data/quests.js';
import type { HabitatClock, HungerInterval } from '../clock.js';
import { DUEL_START_RATING } from '../../data/battle/constants.js';

// One anonymous timestamp for an explicitly initialized game. Legacy games
// have no row. Per-player deletion and reset must never move this boundary.
export const gameControlEpoch = sqliteTable('game_control_epoch', {
  id: integer('id').primaryKey(),
  afterMs: integer('after_ms').notNull(),
}, t => [check('single_control_epoch', sql`${t.id} = 1 AND ${t.afterMs} > 0`)]);

// One aggregate clock. It stores no user, guild, interaction ID or order details.
export const foodOrderClock = sqliteTable('food_order_clock', {
  id: integer('id').primaryKey(),
  latestAt: integer('latest_at_ms').notNull().default(0),
  lastLifecycleAt: integer('last_lifecycle_at_ms'),
  // Egg and dig quotes share anonymous lifecycle times. Each has its own release cutoff.
  latestEggAt: integer('latest_egg_at_ms'),
  expiredEggAt: integer('expired_egg_at_ms'),
  eggReleaseAt: integer('egg_release_at_ms'),
  digReleaseAt: integer('dig_release_at_ms'),
  // New parks inherit this anonymous cutoff, independently of purchases.
  retiredFightAt: integer('retired_fight_at_ms'),
});

export const users = sqliteTable('users', {
  discordId: text('discord_id').primaryKey(),
  // Old parks use the empty key until deleted. Each newly opened park gets a new identity for Discord controls.
  parkInstance: text('park_instance'),
  // Until the first owner reset or clock change, preserve the park's existing duel controls.
  duelInstance: text('duel_instance'),
  foodOrdersAfter: integer('food_orders_after_ms'),
  // Commands retired by a lifecycle change must expire. A mere quote can
  // be recovered in the same park, but can never become an automatic debit.
  eggRetiredThrough: integer('egg_retired_through_ms'),
  eggReviewThrough: integer('egg_review_through_ms'),
  digReviewThrough: integer('dig_review_through_ms'),
  // One UTC timestamp retires previous slash claim attempts, including early requests.
  digClaimThrough: integer('dig_claim_through_ms'),
  // Last processed slash fight, including gameplay refusals. Never shifted by fast-forward.
  fightThrough: integer('fight_through_ms'),
  digClaimPending: integer('dig_claim_pending', { mode: 'boolean' }).notNull().default(false),
  // Latest observed egg or dig order, retired together on reset or deletion.
  eggOrdersAfter: integer('egg_orders_after_ms'),
  hubOpenedAt: integer('hub_opened_at_ms'),
  hubVerifiedAt: integer('hub_verified_at_ms'),
  lastShopCreditDay: integer('last_shop_credit_day'),
  lastCollectionCreditDay: integer('last_collection_credit_day'),
  // NULL covers both pre-pilot parks and grants already delivered. Only a new park opts in.
  starterPaddock: text('starter_paddock', { enum: ['awaiting_hatch', 'herbivore_paddock', 'carnivore_paddock'] }),
  displayName: text('display_name').notNull().default(''),
  parkName: text('park_name').notNull().default("New Park"),
  parkRating: integer('park_rating').notNull().default(0),
  ratingHighWater: integer('rating_high_water').notNull().default(0),
  legacyRankBest: integer('legacy_rank_best').notNull().default(0),
  cash: integer('cash').notNull().default(500),
  shards: integer('shards').notNull().default(0),
  shardsWindowStart: integer('shards_window_start_ms').notNull().default(0),
  shardsWindowEarned: integer('shards_window_earned').notNull().default(0),
  energy: integer('energy').notNull().default(10),
  energyUpdatedAt: integer('energy_updated_at_ms').notNull().default(0),
  questStreak: integer('quest_streak').notNull().default(0),
  questStreakBest: integer('quest_streak_best').notNull().default(0),
  questChestDays: integer('quest_chest_days').notNull().default(0),
  lastQuestClaimAt: integer('last_quest_claim_at_ms').notNull().default(0),
  // Gates escape, income cap and season ending alerts. Completion reminders
  // are separate. Practice never alerts the defender. Reset keeps this choice.
  alertsEnabled: integer('alerts_enabled', { mode: 'boolean' }).notNull().default(true),
  // Cosmetic prestige ladder (src/data/landmarks.ts). Deliberately read by NOTHING in
  // rating.ts, clock.ts, lotSlots or matchedKindCount: the sink's power-freedom is
  // structural rather than a filter someone has to remember. Monotone — only the next
  // tier is ever purchasable — which is also what removes the refund question.
  landmarkTier: integer('landmark_tier').notNull().default(0),
  // Monotone, stamped by recomputeRating alongside ratingHighWater. Gates attraction
  // slots, catalog rungs and milestones. Deliberately NO CHECK constraint: SQLite's
  // ALTER grammar has no ADD CONSTRAINT, so adding one forces a full users table
  // recreate (drizzle/0003_tricky_zuras.sql is the proof — its only delta was a CHECK).
  // users.duelRating is the shipped precedent for declining one. A high-water is never
  // decremented, so there is no underflow to guard.
  attendanceHighWater: integer('attendance_high_water').notNull().default(0),
  // The showcase a visitor sees on your park card. `motto` is free text; mention
  // injection is already dead because src/index.ts sets allowedMentions: { parse: [] }
  // client-wide, the same shield /park rename relies on — do not add a second
  // sanitiser here, it would only be a second thing to keep in sync.
  motto: text('motto').notNull().default(''),
  // Deliberately NO foreign key to dinos.id: a featured dino can be sold, traded away
  // or reset, and a dangling reference must resolve to "no feature" rather than error.
  // Same reasoning as breedings.parentA/parentB. Resolution happens at read time in
  // src/modules/park/showcase.ts; nothing sweeps this column.
  featuredDinoId: integer('featured_dino_id'),
  // Elo, the ONE thing spec 3b stores that cannot be derived: it is order-dependent,
  // so replaying the duels log cannot rebuild it. A plain integer, never ×100 like
  // parkRating. Deliberately no CHECK constraint — see src/data/battle/elo.ts.
  duelRating: integer('duel_rating').notNull().default(DUEL_START_RATING),
  // The squad this player fields in duels, or [] to fall back to their top 3 by level.
  // No foreign key, same reasoning as featuredDinoId above: a listed dino can be sold,
  // traded away or reset, and a dangling id must resolve to "not in my squad" rather
  // than error. duelSquad() filters at read time; nothing sweeps this column.
  duelSquad: text('duel_squad', { mode: 'json' }).$type<number[]>().notNull().default([]),
  lastCollectAt: integer('last_collect_at_ms').notNull(),
  pendingParkCash: real('pending_park_cash').notNull().default(0),
  incomeSettledAt: integer('income_settled_at_ms'),
  legacyIncomeUntil: integer('legacy_income_until_ms'),
  incomeWindowStart: integer('income_window_start_ms'),
  createdAt: integer('created_at_ms').notNull(),
}, (t) => [
  check('cash_nonneg', sql`${t.cash} >= 0`),
  check('shards_nonneg', sql`${t.shards} >= 0`),
  check('energy_nonneg', sql`${t.energy} >= 0`),
]);

// Operational evidence is separate from reversible transactions. Retain across
// progress resets, remove with the account, and expire independently of gameplay.
export const ownerActions = sqliteTable('owner_actions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull().references(() => users.discordId, { onDelete: 'cascade' }),
  role: text('role', { enum: ['owner'] }).notNull(),
  action: text('action', { enum: ['give', 'reset', 'fast-forward', 'reverse'] }).notNull(),
  createdAt: integer('created_at_ms').notNull(),
  changes: text('changes', { mode: 'json' }).$type<Record<string, [number, number] | number>>().notNull(),
}, t => [
  index('owner_actions_park').on(t.userId, t.id),
  index('owner_actions_expiry').on(t.createdAt),
]);

// A legacy presence row can outlive a park, so its owner can also request erasure.
export const accountDeletionRequests = sqliteTable('account_deletion_requests', {
  userId: text('user_id').primaryKey(),
  token: text('token').notNull(),
  expiresAt: integer('expires_at_ms').notNull(),
});

// Count outgoing offers until their original limit expires after a recipient erases their account.
export const personalOfferUsage = sqliteTable('personal_offer_usage', {
  userId: text('user_id').notNull().references(() => users.discordId, { onDelete: 'cascade' }),
  offeredAt: integer('offered_at_ms').notNull(),
  quantity: integer('quantity').notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.offeredAt] })]);

export const personalDuelResults = sqliteTable('personal_duel_results', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull().references(() => users.discordId, { onDelete: 'cascade' }),
  result: text('result', { enum: ['win', 'loss', 'draw'] }).notNull(),
  eloDelta: integer('elo_delta').notNull(),
  mode: text('mode', { enum: ['ghost', 'live'] }).notNull(),
  createdAt: integer('created_at_ms').notNull(),
}, (t) => [index('personal_duels_user').on(t.userId)]);

export const foodInventory = sqliteTable('food_inventory', {
  userId: text('user_id').notNull().references(() => users.discordId),
  foodId: text('food_id').notNull(),
  qty: integer('qty').notNull().default(0),
  listedQty: integer('listed_qty').notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.userId, t.foodId] }),
  check('food_qty_nonneg', sql`${t.qty} >= 0`),
]);

export const lots = sqliteTable('lots', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull().references(() => users.discordId),
  type: text('type', { enum: ['paddock', 'facility'] }).notNull(),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  level: integer('level').notNull().default(1),
  decor: text('decor', { mode: 'json' }).$type<string[]>().notNull().default([]),
}, (t) => [index('lots_user').on(t.userId)]);

export const dinos = sqliteTable('dinos', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull().references(() => users.discordId),
  tradeListed: integer('trade_listed', { mode: 'boolean' }).notNull().default(false),
  lotId: integer('lot_id').references(() => lots.id),
  speciesId: text('species_id').notNull(),
  nickname: text('nickname'),
  // Only the latest wrong-habitat warning may authorize a move. The animal owns its lifetime.
  pendingAssignment: text('pending_assignment', { mode: 'json' })
    .$type<{ token: string; lotId: number; kind: string; from: number | null; expiresAt: number }>(),
  hunger: integer('hunger').notNull().default(100),
  lastFedAt: integer('last_fed_at_ms').notNull(),
  storedHungerAgeMs: integer('stored_hunger_age_ms').notNull().default(0),
  hungerHistory: text('hunger_history', { mode: 'json' }).$type<HungerInterval[]>().notNull().default([]),
  habitatClock: text('habitat_clock', { mode: 'json' }).$type<HabitatClock>(),
  escapedAt: integer('escaped_at_ms'),
  viaTrade: integer('via_trade', { mode: 'boolean' }).notNull().default(false),
  battleXp: integer('battle_xp').notNull().default(0),
  traits: text('traits', { mode: 'json' }).$type<string[]>().notNull().default([]),
  hatchedAt: integer('hatched_at_ms').notNull(),
  // (user_id, lot_id) rather than (user_id) alone: every per-player read is a leftmost-prefix
  // match either way, and the second column additionally serves the paddock-occupancy check in
  // park/dinos.ts for the same write cost — lot_id only moves on assign/unassign, so the
  // frequent writes (feed, battle XP, splice) never relocate a row within this index.
}, (t) => [index('dinos_user_lot').on(t.userId, t.lotId), index('dinos_lot').on(t.lotId)]);

export const eggs = sqliteTable('eggs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull().references(() => users.discordId),
  rarity: text('rarity', { enum: ['common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic'] }).notNull(),
  speciesId: text('species_id'),
  source: text('source', { enum: ['expedition', 'shop', 'trade', 'admin', 'battle', 'breeding', 'quest', 'guests'] }).notNull(),
  viaTrade: integer('via_trade', { mode: 'boolean' }).notNull().default(false),
  tradeListed: integer('trade_listed', { mode: 'boolean' }).notNull().default(false),
  // Bred eggs carry their rolled inheritance here; wild eggs stay [] and roll at hatch.
  // An empty array on a BRED egg is a real result (25% under BRED_SLOT_ODDS), not "unset",
  // so hatchEgg discriminates on `source`, never on this array's length.
  traits: text('traits', { mode: 'json' }).$type<string[]>().notNull().default([]),
  obtainedAt: integer('obtained_at_ms').notNull(),
  incubationStartedAt: integer('incubation_started_at_ms'),
  hatchesAt: integer('hatches_at_ms'),
}, (t) => [index('eggs_user').on(t.userId)]);

// These are historical item numbers, not live ownership links. A transfer
// or sale must neither move nor destroy the hatching park's receipt.
export const hatchReceipts = sqliteTable('hatch_receipts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull().references(() => users.discordId, { onDelete: 'cascade' }),
  eggId: integer('egg_id').notNull(),
  dinoId: integer('dino_id').notNull(),
  speciesId: text('species_id').notNull(),
  source: text('source').notNull(),
  viaTrade: integer('via_trade', { mode: 'boolean' }).notNull(),
  hatchedAt: integer('hatched_at_ms').notNull(),
}, t => [
  index('hatch_receipts_park').on(t.userId, t.id),
  index('hatch_receipts_expiry').on(t.hatchedAt),
]);

export const battleProgress = sqliteTable('battle_progress', {
  userId: text('user_id').notNull().references(() => users.discordId),
  stageId: text('stage_id').notNull(),
  stars: integer('stars').notNull().default(0),
  firstClearedAt: integer('first_cleared_at_ms'),
  attempts: integer('attempts').notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.userId, t.stageId] }),
  check('stars_range', sql`${t.stars} >= 0 AND ${t.stars} <= 3`),
]);

// parentA/parentB deliberately carry NO foreign key to dinos.id: a claimed row is
// history, and the dino it names may later be sold. While a breeding is pending its
// parents are locked (src/core/locks.ts), so they cannot vanish mid-flight.
export const breedings = sqliteTable('breedings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull().references(() => users.discordId),
  parentA: integer('parent_a').notNull(),
  parentB: integer('parent_b').notNull(),
  rarity: text('rarity', { enum: ['common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic'] }).notNull(),
  speciesId: text('species_id'),
  traits: text('traits', { mode: 'json' }).$type<string[]>().notNull().default([]),
  viaTrade: integer('via_trade', { mode: 'boolean' }).notNull().default(false),
  startedAt: integer('started_at_ms').notNull(),
  readyAt: integer('ready_at_ms').notNull(),
  claimedAt: integer('claimed_at_ms'),
  // Half of the pair covering locksFor's two table filters — the unclaimed-breedings one.
  // The other half is trades_status_from. See CLAUDE.md's locksFor note.
  // claimed_at_ms is nullable and SQLite indexes NULLs, so `claimed_at_ms IS NULL` uses it.
}, (t) => [index('breedings_user_claimed').on(t.userId, t.claimedAt)]);

export interface ExpeditionRewardTerms { expeditionCash: number; expeditionOddsShift: -1 | 0 | 1 }

export const expeditions = sqliteTable('expeditions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull().references(() => users.discordId),
  siteId: text('site_id').notNull(),
  departedAt: integer('departed_at_ms').notNull(),
  rewardTerms: text('reward_terms', { mode: 'json' }).$type<ExpeditionRewardTerms>(),
  returnsAt: integer('returns_at_ms').notNull(),
  loot: text('loot', { mode: 'json' })
    .$type<{ eggRarity: string; cash: number; food: { foodId: string; qty: number } } | null>(),
  claimedAt: integer('claimed_at_ms'),
  // Same predicate shape as breedings_user_claimed, on a table that likewise keeps claimed
  // rows as history and therefore grows without bound.
}, (t) => [index('expeditions_user_claimed').on(t.userId, t.claimedAt)]);

export interface TradeSide { dinoIds: number[]; eggIds: number[]; cash: number; foods: Record<string, number> }

export const tradeCreditPairs = sqliteTable('trade_credit_pairs', {
  day: integer('day').notNull(),
  firstUser: text('first_user').notNull().references(() => users.discordId, { onDelete: 'cascade' }),
  secondUser: text('second_user').notNull().references(() => users.discordId, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.day, t.firstUser, t.secondUser] })]);

export const trades = sqliteTable('trades', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  fromUser: text('from_user').notNull().references(() => users.discordId),
  toUser: text('to_user').notNull().references(() => users.discordId),
  offer: text('offer', { mode: 'json' }).$type<TradeSide>().notNull(),
  request: text('request', { mode: 'json' }).$type<TradeSide>().notNull(),
  status: text('status', { enum: ['pending', 'accepted', 'declined', 'cancelled', 'expired'] }).notNull().default('pending'),
  createdAt: integer('created_at_ms').notNull(),
  resolvedAt: integer('resolved_at_ms'),
  // `status` leads deliberately: it is the lowest-cardinality column and the only predicate
  // expireStale filters on, so this one index serves both locksFor's per-user escrow read and
  // expireStale's unscoped `status = 'pending'` scan, which has no user scope to narrow it.
  // The deliberate cost: createTrade's daily-cap read filters from_user + created_at_ms with
  // NO status predicate, so it cannot use this index at all. Judged worth it — that is one
  // rate-limit check against three hotter readers.
}, (t) => [
  index('trades_status_from').on(t.status, t.fromUser, t.createdAt),
  // The mirror of trades_status_from, for the one read that scopes by RECIPIENT: the hub's
  // "an offer is waiting on you" row. Nothing else in src/ reads by to_user — locksFor is
  // deliberately from_user only, because escrow holds the OFFERER's items — so without this
  // index that read is a full scan of every pending trade in the database with the user
  // filter applied in JavaScript, which is the one hub cost that grows with the player base
  // rather than with the park. `status` leads for the same reason it leads on the twin.
  index('trades_status_to').on(t.status, t.toUser, t.createdAt),
]);

export const txLog = sqliteTable('tx_log', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull(),
  cashDelta: integer('cash_delta').notNull().default(0),
  foodDelta: integer('food_delta').notNull().default(0),
  foodId: text('food_id'),
  shardsDelta: integer('shards_delta').notNull().default(0),
  reason: text('reason').notNull(),
  createdAt: integer('created_at_ms').notNull(),
  // The tx_log.id this row reverses. Deliberately not a DB-level foreign key: nothing in
  // src/ ever deletes a ledger row, and a self-reference costs drizzle type inference for
  // nothing. A reversal is a compensating ENTRY — the target row is never edited.
  reversesId: integer('reverses_id'),
  // A spent confirmation survives egg hatching, refunds and park resets with its original charge.
  purchaseMessageId: text('purchase_message_id'),
  purchasedEggId: integer('purchased_egg_id'),
  // The confirmation key stays spent across a reset. Clear the private trait result.
  spliceResult: text('splice_result'),
  // Machine-written food totals are separate from optional operator notes, which may be redacted.
  feedBatch: text('feed_batch'),
  note: text('note'),
  // PARTIAL: only reversal rows carry a reverses_id, so an ordinary charge — on what will
  // become the largest table in the schema — pays essentially nothing, while the
  // double-reversal guard stays logarithmic. Same shape as timers_due.
}, (t) => [
  // SQLite orders matching entries by rowid (the ledger ID) inside this index.
  index('tx_log_user').on(t.userId),
  // Park checks need the latest reset even after many newer ordinary receipts.
  index('tx_log_reset').on(t.userId).where(sql`${t.reason} = 'admin:reset'`),
  // Match parkRequestState's eligible writer list. It must also check the
  // timestamp and purchase key before accepting a receipt as opening evidence.
  index('tx_log_park_proof').on(t.userId).where(sql`${t.reason} = 'feed:batch:v1' OR ${t.reason} GLOB 'build:*' OR ${t.reason} GLOB 'shop-egg:*' OR ${t.reason} GLOB 'expedition:*'`),
  index('tx_log_reverses').on(t.reversesId).where(sql`${t.reversesId} is not null`),
  uniqueIndex('tx_log_purchase_message').on(t.purchaseMessageId).where(sql`${t.purchaseMessageId} is not null`),
]);

export const timers = sqliteTable('timers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  kind: text('kind').notNull(),
  userId: text('user_id').notNull(),
  refId: integer('ref_id').notNull(),
  originGuildId: text('origin_guild_id'),
  firesAt: integer('fires_at_ms').notNull(),
  handledAt: integer('handled_at_ms'),
  // PARTIAL on purpose. Nothing prunes handled timers in normal operation — only adminReset's
  // per-user wipe ever removes one — so this table only grows, and the
  // scheduler tick scans it every 30 seconds forever. A handled row is never read again by any
  // query in src/, so indexing one would be pure waste — restricting the index to the unhandled
  // rows keeps it the size of the live working set no matter how large the table gets, and makes
  // the tick's cost independent of the handled backlog.
}, (t) => [index('timers_due').on(t.firesAt).where(sql`${t.handledAt} is null`)]);

// Only active recurring jobs hold a row. The increasing ID separates a
// replacement worker from an old handler that resumes after takeover.
export const timerRuns = sqliteTable('timer_runs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  slot: text('slot').notNull().unique(),
  timerId: integer('timer_id').notNull().references(() => timers.id, { onDelete: 'cascade' }),
  heartbeat: integer('heartbeat').notNull().default(0),
});

// Historical presence has no record of consent. New server boards use leaderboardMembers.
export const userGuilds = sqliteTable('user_guilds', {
  userId: text('user_id').notNull(),
  guildId: text('guild_id').notNull(),
  lastSeenAt: integer('last_seen_at_ms').notNull(),
  // The PK's leftmost column is user_id, so /top's server-scoped membership lookup — the one
  // guild_id-only read in the codebase — cannot use it. This is that gap, not a duplicate of it.
}, (t) => [primaryKey({ columns: [t.userId, t.guildId] }), index('user_guilds_guild').on(t.guildId)]);

export const leaderboardMembers = sqliteTable('leaderboard_members', {
  discordJoinedAt: integer('discord_joined_at'),
  joinRequestId: text('join_request_id'),
  guildId: text('guild_id').notNull(),
  userId: text('user_id').notNull().references(() => users.discordId, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.guildId, t.userId] })]);

export const parkTourShares = sqliteTable('park_tour_shares', {
  grantId: text('grant_id').notNull(),
  guildId: text('guild_id').notNull(),
  userId: text('user_id').notNull().references(() => users.discordId, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.guildId, t.userId] }), index('park_tour_shares_user').on(t.userId)]);

export const guildSettings = sqliteTable('guild_settings', {
  guildId: text('guild_id').primaryKey(),
  notifyChannelId: text('notify_channel_id'),
  // Off by default: a server that set a channel for hatch pings never asked for
  // a daily world bulletin in it.
  worldBroadcast: integer('world_broadcast', { mode: 'boolean' }).notNull().default(false),
  worldNewsAttemptDay: integer('world_news_attempt_day'),
});

export const userStats = sqliteTable('user_stats', {
  userId: text('user_id').notNull().references(() => users.discordId),
  stat: text('stat').notNull(),
  value: integer('value').notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.userId, t.stat] }),
  check('stat_value_nonneg', sql`${t.value} >= 0`),
]);

export const dailyQuests = sqliteTable('daily_quests', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull().references(() => users.discordId),
  dayKey: text('day_key').notNull(),
  slot: integer('slot').notNull(),
  questId: text('quest_id').notNull(),
  issuedDefinition: text('issued_definition', { mode: 'json' }).$type<QuestDef>(),
  baseline: integer('baseline').notNull(),
  target: integer('target').notNull(),
  claimedAt: integer('claimed_at_ms'),
  notifiedAt: integer('notified_at_ms'),
}, (t) => [uniqueIndex('daily_quests_user_day_slot').on(t.userId, t.dayKey, t.slot)]);

export const questChestDates = sqliteTable('quest_chest_dates', {
  userId: text('user_id').notNull().references(() => users.discordId, { onDelete: 'cascade' }),
  dayKey: text('day_key').notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.dayKey] })]);

export const achievementClaims = sqliteTable('achievement_claims', {
  userId: text('user_id').notNull().references(() => users.discordId),
  trackId: text('track_id').notNull(),
  tier: integer('tier').notNull(),
  claimedAt: integer('claimed_at_ms').notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.trackId, t.tier] })]);

// A grouped care DM reserves one row per condition before reaching Discord.
export type CareDeliveryState = 'legacy' | 'uncertain' | 'delivered' | 'blocked' | 'retryable' | 'exhausted' | 'covered' | 'muted';
export const alertsSent = sqliteTable('alerts_sent', {
  userId: text('user_id').notNull().references(() => users.discordId),
  kind: text('kind').notNull(),
  refId: integer('ref_id').notNull(),
  tier: text('tier').notNull(),
  firedForMs: integer('fired_for_ms').notNull(),
  sentAt: integer('sent_at_ms').notNull(),
  deliveryState: text('delivery_state').$type<CareDeliveryState | 'expired' | 'obsolete'>().notNull().default('legacy'),
  attempts: integer('attempts').notNull().default(0),
}, (t) => [primaryKey({ columns: [t.userId, t.kind, t.refId, t.tier] })]);

// Which species a player has EVER owned. Like alerts_sent above, this records that a
// side effect happened — it is NOT derived state, and it deliberately cannot be
// re-derived: ownership is destructive (/sell deletes the dino, trading moves it,
// adminReset deletes it) and tx_log carries no species column, so live inventory
// cannot answer "have they ever had one". firstAt is the earliest acquisition, kept
// by INSERT OR IGNORE on the composite key rather than overwritten.
export const speciesSeen = sqliteTable('species_seen', {
  userId: text('user_id').notNull().references(() => users.discordId),
  speciesId: text('species_id').notNull(),
  firstAt: integer('first_at_ms').notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.speciesId] })]);

// A practice fight leaves only a temporary, directional cooldown. No result
// or rating is retained. Either park can disappear before the expiry sweep.
export const practiceCooldowns = sqliteTable('practice_cooldowns', {
  challengerId: text('challenger_id').notNull().references(() => users.discordId, { onDelete: 'cascade' }),
  defenderId: text('defender_id').notNull().references(() => users.discordId, { onDelete: 'cascade' }),
  until: integer('until_ms').notNull(),
}, t => [
  primaryKey({ columns: [t.challengerId, t.defenderId] }),
  index('practice_defender').on(t.defenderId),
  index('practice_expiry').on(t.until),
]);

// Only a digest of the Discord card ID and expiry, plus the original deadline.
// Cleanup keeps just one anonymous retirement deadline in a reserved row.
// No account links or results. A new message always has a distinct ID.
export const duelAnswers = sqliteTable('duel_answers', {
  card: text('card').primaryKey(),
  expiresAt: integer('expires_at_ms').notNull(),
}, t => [index('duel_answers_expiry').on(t.expiresAt)]);

// Ranked matches only. Existing ghost rows predate practice and remain
// ranked. The log also anchors pair cooldowns and live challenge replays.
//   result:   ALWAYS from the challenger's side, so no reader has to flip it.
//   eloDelta: the challenger's signed change; the defender's is its exact negation.
export const duels = sqliteTable('duels', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  challengerId: text('challenger_id').notNull().references(() => users.discordId),
  defenderId: text('defender_id').notNull().references(() => users.discordId),
  mode: text('mode', { enum: ['ghost', 'live'] }).notNull(),
  result: text('result', { enum: ['win', 'loss', 'draw'] }).notNull(),
  eloDelta: integer('elo_delta').notNull(),
  createdAt: integer('created_at_ms').notNull(),
});

// The season track (spec 4d). One row per (user, season) the player was active in —
// deliberately NOT swept the way daily_quests sweeps other dayKeys, because badgeAt on a
// PAST row is the permanent record of that season's capstone. Twelve rows per player per
// year.
//
// `baselines` freezes EVERY StatId at roll time, not only the ones the ladder currently
// reads: a source added in a later season would otherwise find no key, read the baseline
// as 0, and credit that player's whole lifetime counter in one tick.
//
// Never derive points for a PAST season — user_stats keeps growing after a season ends,
// so a delta against an old baseline climbs forever. A past row's meaning is badgeAt.
// Global content releases, keyed by the first absolute UTC season using each ladder.
export const seasonRewardLadders = sqliteTable('season_reward_ladders', {
  firstSeason: integer('first_season').primaryKey(),
  rungs: text('rungs', { mode: 'json' }).$type<SeasonRung[]>().notNull(),
});

export const keeperRelease = sqliteTable('keeper_release', {
  id: integer('id').primaryKey(),
  firstSeason: integer('first_season').notNull(),
});

// The active season keeps its existing terms even on a late upgrade.
export const tradeSeasonRelease = sqliteTable('trade_season_release', {
  id: integer('id').primaryKey(),
  firstSeason: integer('first_season').notNull(),
});

export const seasonProgress = sqliteTable('season_progress', {
  userId: text('user_id').notNull().references(() => users.discordId),
  seasonIndex: integer('season_index').notNull(),
  baselines: text('baselines', { mode: 'json' }).$type<Record<string, number>>().notNull().default({}),
  headStart: integer('head_start').notNull().default(0),
  badgeAt: integer('badge_at_ms'),
  keeperDays: integer('keeper_days').notNull().default(0),
  keeperDay: integer('keeper_day'),
  tradeCreditDay: integer('trade_credit_day'),
  // NULL retains the old per-pair rule for a season already in progress.
  tradeCredits: integer('trade_credits'),
  keeperActions: integer('keeper_actions').notNull().default(0),
  // High-water mark for the "season reward ready" hint (src/modules/daily/hooks.ts):
  // the highest rung idx already announced. -1 is the sentinel for "nothing announced
  // yet" — rung indices are 0-based, so it can never collide with a real rung.
  hintedRung: integer('hinted_rung').notNull().default(-1),
  createdAt: integer('created_at_ms').notNull(),
  // Same shape as user_guilds_guild: the PK leads with user_id, so /top season's board-wide read
  // (scoped to the CURRENT season index, across all players) cannot use it. Per-player reads in
  // daily/season.ts keep using the PK unchanged.
}, (t) => [
  primaryKey({ columns: [t.userId, t.seasonIndex] }),
  index('season_progress_season_user').on(t.seasonIndex, t.userId),
]);

// Consumable rungs only. The badge is seasonProgress.badgeAt, not a row here, because it
// is granted on crossing rather than claimed — keeping them apart is what stops an
// unclaimed rung 8 from silently costing a permanent collectible.
export const seasonClaims = sqliteTable('season_claims', {
  userId: text('user_id').notNull().references(() => users.discordId),
  seasonIndex: integer('season_index').notNull(),
  rung: integer('rung').notNull(),
  claimedAt: integer('claimed_at_ms').notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.seasonIndex, t.rung] })]);

export const attractions = sqliteTable('attractions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull().references(() => users.discordId),
  kind: text('kind').notNull(),
  level: integer('level').notNull().default(1),
  // History, not a due-time: adminFastForward deliberately does NOT shift this, the
  // same decision species_seen.first_at_ms records. If a build cooldown is ever added,
  // THAT column must shift.
  builtAt: integer('built_at_ms').notNull(),
  // Indexed for the same reason as lots/dinos, and it was nearly skipped for a bad one: a
  // player's own attraction rows are capped by catalog size, but a SCAN reads the whole
  // table, not one player's slice, so the cost tracks total players rather than per-player
  // rows. buildParkSnapshot reads this on the /park view render path.
}, (t) => [index('attractions_user').on(t.userId)]);

// One row per claimed milestone. Composite primary key rather than uniqueIndex, matching
// season_claims and achievement_claims — the shipped claim-ledger shape.
export const attendanceClaims = sqliteTable('attendance_claims', {
  userId: text('user_id').notNull().references(() => users.discordId),
  milestone: integer('milestone').notNull(),
  claimedAt: integer('claimed_at_ms').notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.milestone] })]);
