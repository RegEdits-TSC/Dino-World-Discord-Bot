import { answerChallenge } from '../src/modules/duels/service.js';
import { DUEL_CHALLENGE_TTL_MS } from '../src/data/battle/constants.js';
import { Scheduler } from '../src/core/scheduler.js';
import { claimFromCommand } from '../src/modules/expeditions/service.js';
import { orderDig } from '../src/modules/expeditions/orders.js';
import { directEgg } from '../src/modules/shop/direct-egg.js';
import { EconomyService, FEED_BATCH_REASON } from '../src/core/economy.js';
import { fakeCommand, makeCtx, replyText } from './harness.js';
import { battlesModule } from '../src/modules/battles/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { collectIncome } from '../src/modules/park/income.js';
import { describe, it, expect, vi } from 'vitest';
import { parkControlKey, parkRequestState } from '../src/modules/park/control-key.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createDb, migrateDb, schema } from '../src/core/db/index.js';

const DRIZZLE = resolve(process.cwd(), 'drizzle');
const sqlFiles = readdirSync(DRIZZLE).filter((f) => f.endsWith('.sql')).sort();

function execFile(db: InstanceType<typeof Database>, file: string): void {
  const sql = readFileSync(resolve(DRIZZLE, file), 'utf8');
  for (const stmt of sql.split('--> statement-breakpoint')) {
    if (stmt.trim()) db.exec(stmt);
  }
}

it('0060 adds empty worker slots without changing existing timers', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0060')) execFile(db, file);
    db.exec(`INSERT INTO timers(kind, user_id, ref_id, fires_at_ms, handled_at_ms) VALUES
      ('world_broadcast','0',0,10,NULL), ('alert_sweep','0',0,5,6), ('egg_hatch','p',1,50,NULL)`);
    const timers = () => db.prepare('SELECT * FROM timers ORDER BY id').all();
    const before = timers();
    execFile(db, '0060_recurring_timer_ownership.sql');
    expect(timers()).toEqual(before);
    const runs = () => db.prepare('SELECT * FROM timer_runs').all();
    expect(runs()).toEqual([]);
    const claim = db.prepare("INSERT INTO timer_runs(slot,timer_id) VALUES ('world_broadcast:1',1)");
    claim.run();
    expect(() => claim.run()).toThrow(/unique/i);
    db.exec('DELETE FROM timers WHERE id = 1');
    expect(runs()).toEqual([]);
    expect(timers()).toEqual(before.slice(1));
    expect(db.pragma('foreign_key_check')).toEqual([]);
  } finally { db.close(); }
});

it('0059 preserves existing animals without authorizing a pending move', () => {
  const sql = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0059')) execFile(sql, file);
    sql.exec(`INSERT INTO users(discord_id, created_at_ms, last_collect_at_ms) VALUES ('p', 1, 1);
      INSERT INTO dinos(user_id,species_id,nickname,hunger,last_fed_at_ms,hatched_at_ms)
        VALUES ('p','triceratops','Willow',75,3,1);`);
    const before = sql.prepare('SELECT * FROM dinos').get() as object;
    execFile(sql, '0059_housing_confirmation.sql');
    expect(sql.prepare('SELECT * FROM dinos').get()).toEqual({ ...before, pending_assignment: null });
    expect(sql.pragma('foreign_key_check')).toEqual([]);
  } finally { sql.close(); }
});

it('0058 narrows park checks to resets and eligible receipts without changing the latest boundary', () => {
  const db = createDb(':memory:');
  const sql = db.$client;
  try {
    for (const file of sqlFiles.filter(f => f < '0058')) execFile(sql, file);
    sql.exec(`INSERT INTO users(discord_id, created_at_ms, last_collect_at_ms) VALUES ('a', 1, 1), ('b', 1, 1);
      INSERT INTO tx_log (user_id, reason, cash_delta, created_at_ms) VALUES
        ('a', 'admin:reset', 0, 500), ('a', 'battle:coastal_dig_1', 25, 501),
        ('a', 'admin:reset', 0, 300), ('b', 'admin:reset', 0, 700),
        ('a', 'admin:reset-extra', 10, 801), ('a', 'build:example', -12, 803);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000)
        INSERT INTO tx_log (user_id, reason, cash_delta, created_at_ms)
        SELECT 'a', 'battle:coastal_dig_1', 1, i+900 FROM n`);
    const clock = makeCtx({ nowMs: 10000 });
    try {
      const game = { ...clock, db, economy: new EconomyService(db), scheduler: new Scheduler(db) };
      const before = parkControlKey(game, 'a');
      const other = parkControlKey(game, 'b');
      const rows = sql.prepare('SELECT * FROM tx_log ORDER BY id').all();
      execFile(sql, '0058_ledger_park_lookups.sql');
      expect(sql.prepare('SELECT * FROM tx_log ORDER BY id').all()).toEqual(rows);
      expect(sql.prepare("SELECT id FROM tx_log INDEXED BY tx_log_reset WHERE reason='admin:reset' ORDER BY id")
        .pluck().all()).toEqual([1, 3, 4]);
      const inspect = vi.spyOn(sql, 'prepare');
      try {
        expect(parkControlKey(game, 'a')).toBe(before);
        expect(parkRequestState(game, 'a', 300)).toBe('expired');
        // The later ledger ID reset at 300 supersedes the earlier timestamp of 500.
        expect(parkRequestState(game, 'a', 400, true)).toBe('review');
        expect(parkRequestState(game, 'a', 900)).toBe('current');
        const queries = inspect.mock.calls.map(call => String(call[0]));
        const key = queries.find(q => q.includes('SELECT MAX(id) FROM tx_log'))!;
        const request = queries.find(q => q.includes('SELECT id, created_at_ms AS stamp FROM tx_log'))!;
        const proof = queries.find(q => q.includes('SELECT created_at_ms AS stamp FROM tx_log'))!;
        for (const [query, args, index] of [
          [key, ['admin:reset', 'a'], 'tx_log_reset'],
          [request, ['a', 'admin:reset'], 'tx_log_reset'],
          [proof, ['a', 3, FEED_BATCH_REASON, 1], 'tx_log_park_proof'],
        ] as const) {
          const plan = sql.prepare('EXPLAIN QUERY PLAN ' + query).all(...args) as { detail: string }[];
          const bounds = index === 'tx_log_park_proof' ? '(user_id=? AND rowid>?)' : '(user_id=?)';
          const step = plan.find(r => r.detail.startsWith('SEARCH tx_log '));
          expect(step?.detail).toContain('INDEX ' + index + ' ' + bounds);
        }
      } finally { inspect.mockRestore(); }
      sql.exec("INSERT INTO tx_log(user_id, reason, cash_delta, created_at_ms) VALUES ('a','admin:reset',0,10001)");
      expect(parkControlKey(game, 'a')).not.toEqual(before);
      expect(parkControlKey(game, 'b')).toEqual(other);
      expect(parkRequestState(game, 'a', 10000)).toBe('expired');
      expect(parkRequestState(game, 'a', 10002)).toBe('review');
      for (const reason of [FEED_BATCH_REASON, 'build:lot', 'shop-egg:rare', 'expedition:coastal_dig']) {
        sql.prepare("INSERT INTO tx_log(user_id, reason, cash_delta, created_at_ms) VALUES ('a',?,0,10002)").run(reason);
        expect(parkRequestState(game, 'a', 10003)).toBe('current');
        sql.exec("INSERT INTO tx_log(user_id, reason, cash_delta, created_at_ms) VALUES ('a','admin:reset',0,10001)");
      }
      expect(sql.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally { clock.db.$client.close(); }
  } finally { sql.close(); }
});

it('0057 protects a park opened after an empty upgrade and clock rewind', async () => {
  const db = createDb(':memory:');
  const clock = makeCtx({ nowMs: 1 });
  try {
    for (const file of sqlFiles) execFile(db.$client, file);
    const through = db.select().from(schema.foodOrderClock).get()!.retiredFightAt!;
    expect(through).toBeGreaterThan(1);
    const upgraded = { ...clock, db, economy: new EconomyService(db), scheduler: new Scheduler(db) };
    const park = getOrCreateUser(upgraded, 'keeper', 'Keeper');
    expect(park.fightThrough).toBe(through);
    const dino = db.insert(schema.dinos).values({ userId: 'keeper', speciesId: 'tyrannosaurus',
      hatchedAt: 1, lastFedAt: 1 }).returning().get();
    const old = fakeCommand({ name: 'battle', sub: 'fight', user: 'keeper', createdTimestamp: through,
      options: { stage: 'coastal_dig_1', dino1: dino.id } });
    await battlesModule.commands[0].execute(upgraded, old.asChatInput());
    expect(replyText(old.replies[0])).toContain('out of date');
    expect(db.select().from(schema.users).get()!.energy).toBe(park.energy);
    expect(db.select().from(schema.battleProgress).all()).toEqual([]);
  } finally { db.$client.close(); clock.db.$client.close(); }
});

it('0057 retires earlier slash fights while preserving existing parks and progress', async () => {
  const db = createDb(':memory:');
  const clock = makeCtx({ nowMs: 13 * 86_400_000 });
  try {
    for (const file of sqlFiles.filter(f => f < '0057')) execFile(db.$client, file);
    db.$client.exec(`INSERT INTO users(discord_id, created_at_ms, last_collect_at_ms, energy, cash)
      VALUES ('keeper', 1, 1, 7, 600);
      INSERT INTO battle_progress(user_id, stage_id, stars, attempts, first_cleared_at_ms)
      VALUES ('keeper','coastal_dig_1',3,12,5)`);
    const before = db.$client.prepare('SELECT * FROM battle_progress').all();
    const balances = db.$client.prepare('SELECT energy, cash FROM users').all();
    for (const file of sqlFiles.filter(f => f >= '0057')) execFile(db.$client, file);
    const through = db.select().from(schema.users).get()!.fightThrough!;
    expect(through).toBeGreaterThan(5);
    expect(db.select().from(schema.foodOrderClock).get()!.retiredFightAt).toBe(through);
    const upgraded = { ...clock, db, economy: new EconomyService(db), scheduler: new Scheduler(db) };
    const dino = db.insert(schema.dinos).values({ userId: 'keeper', speciesId: 'tyrannosaurus',
      hatchedAt: clock.now(), lastFedAt: clock.now() }).returning().get();
    const fight = async (createdTimestamp: number) => {
      const request = fakeCommand({ name: 'battle', sub: 'fight', user: 'keeper', createdTimestamp,
        options: { stage: 'coastal_dig_1', dino1: dino.id } });
      await battlesModule.commands[0].execute(upgraded, request.asChatInput());
      return request.replies;
    };
    for (const issued of [5, through]) expect(replyText((await fight(issued))[0])).toContain('out of date');
    expect(db.$client.prepare('SELECT * FROM battle_progress').all()).toEqual(before);
    expect(db.$client.prepare('SELECT energy, cash FROM users').all()).toEqual(balances);
    expect(await fight(through + 1)).toHaveLength(4);
    expect(db.select().from(schema.battleProgress).get()!.attempts).toBe(13);
  } finally { db.$client.close(); clock.db.$client.close(); }
});

it('0056 retires old invitations across restart and clock rewind without changing matches or timers', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0056')) execFile(db, file);
    db.exec(`INSERT INTO users (discord_id, created_at_ms, last_collect_at_ms, cash)
      VALUES ('a', 1, 1, 300), ('b', 1, 1, 400);
      INSERT INTO duels(challenger_id,defender_id,mode,result,elo_delta,created_at_ms)
      VALUES ('a','b','live','win',16,100);
      INSERT INTO practice_cooldowns VALUES ('b','a',5000)`);
    const history = () => db.prepare('SELECT * FROM duels').all();
    const before = history();
    execFile(db, '0056_duel_declines.sql');
    expect(history()).toEqual(before);
    expect(db.prepare('SELECT * FROM practice_cooldowns').raw().all()).toEqual([['b', 'a', 5000]]);
    expect(db.prepare('SELECT * FROM duel_answers').all()).toEqual([]);
    // Current handlers read the complete users row, including later additive columns.
    for (const file of sqlFiles.filter(f => f > '0056_duel_declines.sql')) execFile(db, file);
    const upgradedAt = 3_600_000;
    // The old host minted a card one minute ahead of the migration clock.
    const legacyExpiry = upgradedAt + 60_000 + DUEL_CHALLENGE_TTL_MS;
    const reopened = new Database(db.serialize());
    // This hand-applied SQL fixture has no Drizzle journal. Use the harness
    // clock without asking makeCtx to migrate the populated tables again.
    const clock = makeCtx({ nowMs: upgradedAt + 60_000 });
    try {
      const upgraded = drizzle(reopened, { schema });
      const ctx = { ...clock, db: upgraded, economy: new EconomyService(upgraded), scheduler: new Scheduler(upgraded) };
      const ratings = () => reopened.prepare('SELECT duel_rating FROM users').pluck().all();
      const start = ratings();
      expect(() => answerChallenge(ctx, 'accept', 'legacy', 'a', 'b', legacyExpiry, '')).toThrow(/expired/);
      expect(() => answerChallenge(ctx, 'accept', 'drained', 'a', 'b', upgradedAt, '')).toThrow(/expired/);
      expect(ratings()).toEqual(start);
      expect(reopened.prepare('SELECT * FROM duels').all()).toEqual(before);
      ctx.setNow(upgradedAt);
      for (const owner of ['a', 'b']) {
        ctx.db.insert(schema.dinos).values({
          userId: owner, speciesId: 'triceratops', lastFedAt: upgradedAt, hatchedAt: upgradedAt,
        }).run();
      }
      expect(answerChallenge(ctx, 'accept', 'fresh', 'a', 'b', upgradedAt + DUEL_CHALLENGE_TTL_MS, 'r1.')?.mode).toBe('live');
      expect(reopened.prepare('SELECT * FROM duels').all()).toHaveLength(2);
    } finally { reopened.close(); clock.db.$client.close(); }
  } finally { db.close(); }
});

it('0055 retires earlier slash requests without consuming a legacy ready expedition', () => {
  const db = createDb(':memory:');
  const ctx = makeCtx({ nowMs: 13 * 86_400_000 });
  try {
    for (const file of sqlFiles.filter(f => f < '0055')) execFile(db.$client, file);
    db.$client.exec("INSERT INTO users (discord_id, created_at_ms, last_collect_at_ms, cash) VALUES ('u', 1, 1, 300)");
    db.$client.exec("INSERT INTO expeditions (user_id, site_id, departed_at_ms, returns_at_ms) VALUES ('u', 'coastal_dig', 2, 3)");
    for (const file of sqlFiles.filter(f => f >= '0055')) execFile(db.$client, file);
    const cutoff = db.select().from(schema.users).get()!.digClaimThrough!;
    expect(cutoff).toBeGreaterThan(3);
    const upgraded = { ...ctx, db, economy: new EconomyService(db) };
    for (const issued of [3, cutoff]) expect(() => claimFromCommand(upgraded, 'u', issued)).toThrow(/out of date/);
    expect(db.select().from(schema.expeditions).get()!.claimedAt).toBeNull();
    expect(db.select().from(schema.eggs).all()).toHaveLength(0);
    expect(claimFromCommand(upgraded, 'u', cutoff + 1).legacy).toBe(true);
    expect(db.select().from(schema.eggs).all()).toHaveLength(1);
  } finally { db.$client.close(); ctx.db.$client.close(); }
});

it('0054 preserves earlier charges and expires old slash departures through the migration millisecond', () => {
  const db = createDb(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0054')) execFile(db.$client, file);
    db.$client.exec("INSERT INTO users (discord_id, created_at_ms, last_collect_at_ms, cash, hub_opened_at_ms) VALUES ('u', 1, 1, 800, 3)");
    db.$client.exec("INSERT INTO tx_log (user_id, reason, cash_delta, created_at_ms) VALUES ('u','expedition:coastal_dig',-200,4)");
    for (const file of sqlFiles.filter(f => f >= '0054')) execFile(db.$client, file);
    const cutoff = Number(db.$client.prepare('SELECT dig_release_at_ms FROM food_order_clock').pluck().get());
    expect(cutoff).toBeGreaterThan(4);
    const ctx = makeCtx({ nowMs: 13 * 86_400_000 });
    try {
      const upgraded = { ...ctx, db, economy: new EconomyService(db), scheduler: new Scheduler(db) };
      const send = (issued: number) => orderDig(upgraded, 'u', null, 'coastal_dig', undefined, String(issued), issued);
      for (const issued of [4, cutoff]) expect(() => send(issued)).toThrow(/expired/);
      expect(db.select().from(schema.users).get()?.cash).toBe(800);
      expect(db.select().from(schema.txLog).all()).toHaveLength(1);
      expect(send(cutoff + 1)).toMatchObject({ siteId: 'coastal_dig' });
      expect(db.select().from(schema.users).get()?.cash).toBe(600);
    } finally { ctx.db.$client.close(); }
  } finally { db.$client.close(); }
});

it('0054 verifies a legacy Hub at upgrade, never at the earlier interaction time', () => {
  const db = createDb(':memory:');
  const ctx = makeCtx({ nowMs: 13 * 86_400_000 });
  try {
    for (const file of sqlFiles.filter(f => f < '0054')) execFile(db.$client, file);
    db.$client.exec('UPDATE food_order_clock SET egg_release_at_ms = 1');
    db.$client.exec("INSERT INTO users (discord_id, created_at_ms, last_collect_at_ms, cash, hub_opened_at_ms) VALUES ('u', 10, 10, 800, 9)");
    for (const file of sqlFiles.filter(f => f >= '0054')) execFile(db.$client, file);
    const cutoff = db.select().from(schema.foodOrderClock).get()!.digReleaseAt!;
    expect(db.select().from(schema.users).get()?.hubVerifiedAt).toBe(cutoff);
    const upgraded = { ...ctx, db, economy: new EconomyService(db) };
    const buy = (issued: number) => directEgg(upgraded, { id: 'u', displayName: 'Reg' }, 'common', String(issued), issued);
    expect(buy(11)).toHaveProperty('token');
    expect(db.select().from(schema.users).get()?.cash).toBe(800);
    expect(buy(cutoff + 1)).toHaveProperty('id');
    expect(db.select().from(schema.users).get()?.cash).toBe(400);
  } finally { db.$client.close(); ctx.db.$client.close(); }
});

it('rejects redelivery of an already paid one-step order from before 0053', () => {
  const db = createDb(':memory:');
  const ctx = makeCtx({ nowMs: 13 * 86_400_000 });
  const t = ctx.now();
  try {
    for (const file of sqlFiles.filter(f => f < '0053')) execFile(db.$client, file);
    db.$client.exec("INSERT INTO users (discord_id, created_at_ms, last_collect_at_ms, cash, hub_opened_at_ms) VALUES ('u', 1, 1, 4600, 3)");
    db.$client.prepare("INSERT INTO tx_log (user_id, reason, cash_delta, created_at_ms) VALUES ('u','shop-egg:common',-400,?)").run(t);
    db.$client.prepare("INSERT INTO eggs (user_id, rarity, source, obtained_at_ms) VALUES ('u','common','shop',?)").run(t);
    for (const file of sqlFiles.filter(f => f >= '0053')) execFile(db.$client, file);
    const upgraded = { ...ctx, db, economy: new EconomyService(db) };
    const buy = (id: string, issued: number) => directEgg(upgraded, { id: 'u', displayName: 'Reg' }, 'common', id, issued);
    expect(() => buy('old', t)).toThrow(/expired/);
    expect(db.$client.prepare('SELECT cash FROM users').pluck().get()).toBe(4600);
    expect(db.$client.prepare('SELECT COUNT(*) FROM eggs').pluck().get()).toBe(1);
    const cutoff = Number(db.$client.prepare('SELECT egg_release_at_ms FROM food_order_clock').pluck().get());
    expect(() => buy('tie', cutoff)).toThrow(/expired/);
    buy('fresh', cutoff + 1);
    expect(db.$client.prepare('SELECT cash FROM users').pluck().get()).toBe(4200);
  } finally { db.$client.close(); ctx.db.$client.close(); }
});

it('0053 preserves parks and the anonymous food and lifecycle timestamps', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0053')) execFile(db, file);
    db.exec("INSERT INTO users (discord_id, created_at_ms, last_collect_at_ms, cash, hub_opened_at_ms) VALUES ('u', 1, 1, 900, 3)");
    db.exec('UPDATE food_order_clock SET latest_at_ms = 9, last_lifecycle_at_ms = 8');
    execFile(db, '0053_egg_order_boundary.sql');
    expect(db.prepare('SELECT cash, hub_opened_at_ms, egg_orders_after_ms, egg_retired_through_ms, egg_review_through_ms FROM users').raw().get()).toEqual([900, 3, null, null, null]);
    expect(db.prepare('SELECT latest_at_ms, last_lifecycle_at_ms, latest_egg_at_ms, expired_egg_at_ms FROM food_order_clock').raw().get())
      .toEqual([9, 8, null, null]);
  } finally { db.close(); }
});

it('0052 preserves old payments, spent keys and the uniqueness guard without inventing results', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0052')) execFile(db, file);
    const insert = "INSERT INTO tx_log (user_id, reason, shards_delta, created_at_ms, purchase_message_id) VALUES ('u','splice:7',-15,1,?)";
    db.prepare(insert).run(null);
    db.prepare(insert).run('spent');
    execFile(db, '0052_splice_result.sql');
    expect(db.prepare('SELECT id, shards_delta, purchase_message_id, splice_result FROM tx_log ORDER BY id').raw().all())
      .toEqual([[1, -15, null, null], [2, -15, 'spent', null]]);
    expect(() => db.prepare(insert).run('spent')).toThrow(/unique/i);
  } finally { db.close(); }
});

it.each([[700, 696, 701], [698, 702, 703]])(
  '0051 installed in %i with season %i open starts at %i and preserves existing terms', (installed, recorded, first) => {
    const db = new Database(':memory:');
    try {
      for (const file of sqlFiles.filter(f => f < '0051')) execFile(db, file);
      db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms) VALUES ('p',1,1);
        INSERT INTO season_progress(user_id,season_index,baselines,created_at_ms,badge_at_ms)
          VALUES ('p',${recorded},'{"trades_completed":4}',1,5);
        INSERT INTO season_claims(user_id,season_index,rung,claimed_at_ms) VALUES ('p',${recorded},2,4);`);
      db.function('unixepoch', (_: string) => installed * 2592000 + 2591999);
      execFile(db, '0051_trade_season_credit.sql');
      expect(db.prepare('SELECT first_season FROM trade_season_release WHERE id=1').pluck().get()).toBe(first);
      expect(db.prepare('SELECT baselines,badge_at_ms,trade_credit_day,trade_credits FROM season_progress').raw().all())
        .toEqual([['{"trades_completed":4}', 5, null, null]]);
      expect(db.prepare('SELECT rung,claimed_at_ms FROM season_claims').raw().all()).toEqual([[2, 4]]);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally { db.close(); }
  },
);

it('0044 attaches the opening ladder to existing seasons without changing claim positions or balances', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0044')) execFile(db, file);
    db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms,cash) VALUES ('p',1,1,12345);
      INSERT INTO season_progress(user_id,season_index,created_at_ms) VALUES ('p',690,1);
      INSERT INTO season_claims(user_id,season_index,rung,claimed_at_ms) VALUES ('p',690,0,5);`);
    execFile(db, '0044_season_reward_ladders.sql');
    expect(db.prepare('SELECT first_season, json_array_length(rungs), json_extract(rungs,\'\$[0].rewards.cash\') FROM season_reward_ladders').raw().all()).toEqual([[0, 8, 3000]]);
    expect(db.prepare('SELECT season_index,rung,claimed_at_ms FROM season_claims').raw().all()).toEqual([[690, 0, 5]]);
    expect(db.prepare('SELECT cash FROM users').pluck().get()).toBe(12345);
    expect(db.prepare('SELECT COUNT(*) FROM tx_log').pluck().get()).toBe(0);
  } finally { db.close(); }
});

it('0050 preserves existing duel identities, ratings, history and practice timers', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0050')) execFile(db, file);
    db.exec(`INSERT INTO users(discord_id,park_instance,last_collect_at_ms,created_at_ms,duel_rating)
      VALUES ('a','park-a',0,0,1016),('b',NULL,0,0,984);
      INSERT INTO duels(challenger_id,defender_id,mode,result,elo_delta,created_at_ms)
      VALUES ('a','b','live','win',16,1);
      INSERT INTO practice_cooldowns VALUES ('b','a',5000)`);
    const history = () => db.prepare('SELECT * FROM duels').all();
    const before = history();
    execFile(db, '0050_duel_instance.sql');
    expect(db.prepare('SELECT park_instance,duel_instance,duel_rating FROM users ORDER BY discord_id').raw().all())
      .toEqual([['park-a', null, 1016], [null, null, 984]]);
    expect(history()).toEqual(before);
    expect(db.prepare('SELECT * FROM practice_cooldowns').raw().all()).toEqual([['b', 'a', 5000]]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  } finally { db.close(); }
});

it('0049 starts with no practice timers and preserves prior ranked ghost and live results', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0049')) execFile(db, file);
    db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms,duel_rating)
      VALUES ('a',0,0,1016),('b',0,0,984);
      INSERT INTO duels(challenger_id,defender_id,mode,result,elo_delta,created_at_ms)
      VALUES ('a','b','ghost','win',16,1),('b','a','live','draw',0,2)`);
    const history = () => db.prepare('SELECT * FROM duels ORDER BY id').all();
    const before = history();
    execFile(db, '0049_practice_cooldowns.sql');
    expect(history()).toEqual(before);
    expect(db.prepare('SELECT duel_rating FROM users ORDER BY discord_id').pluck().all()).toEqual([1016, 984]);
    expect(db.prepare('SELECT * FROM practice_cooldowns').all()).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  } finally { db.close(); }
});

it('0048 preserves existing animals, eggs and owner history without guessing historical hatch links', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0048')) execFile(db, file);
    db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms) VALUES ('p',1,1);
      INSERT INTO dinos(user_id,species_id,last_fed_at_ms,hatched_at_ms) VALUES ('p','triceratops',1,1);
      INSERT INTO eggs(user_id,rarity,source,obtained_at_ms) VALUES ('p','common','admin',1);
      INSERT INTO owner_actions(user_id,role,action,created_at_ms,changes) VALUES ('p','owner','give',1,'{}');`);
    execFile(db, '0048_hatch_receipts.sql');
    expect(db.prepare('SELECT species_id FROM dinos').pluck().get()).toBe('triceratops');
    expect(db.prepare('SELECT source FROM eggs').pluck().get()).toBe('admin');
    expect(db.prepare('SELECT action FROM owner_actions').pluck().get()).toBe('give');
    expect(db.prepare('SELECT count(*) FROM hatch_receipts').pluck().get()).toBe(0);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  } finally { db.close(); }
});

it('0047 adds empty owner history without changing a populated park or its ledger', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0047')) execFile(db, file);
    db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms,cash) VALUES ('p',1,1,701);
      INSERT INTO tx_log(user_id,reason,cash_delta,created_at_ms) VALUES ('p','admin:give',201,1);`);
    execFile(db, '0047_owner_actions.sql');
    expect(db.prepare('SELECT cash FROM users').pluck().get()).toBe(701);
    expect(db.prepare('SELECT cash_delta FROM tx_log').pluck().get()).toBe(201);
    expect(db.prepare('SELECT count(*) FROM owner_actions').pluck().get()).toBe(0);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  } finally { db.close(); }
});

it('0043 preserves existing board progress and claim stamps for reading with the pre-0043 catalogue', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0043')) execFile(db, file);
    db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms) VALUES ('p',1,1);
      INSERT INTO daily_quests(user_id,day_key,slot,quest_id,baseline,target,claimed_at_ms) VALUES
        ('p','1970-01-01',0,'collect_cash',125,987,NULL), ('p','1970-01-01',1,'incubate_2',5,2,1234),
        ('p','1970-01-01',2,'unrecognized',0,2,NULL), ('p','1970-01-02',-1,'__protected_empty_board',0,0,NULL);`);
    execFile(db, '0043_issued_daily_quests.sql');
    expect(db.prepare(`SELECT quest_id, baseline, target, claimed_at_ms, issued_definition FROM daily_quests ORDER BY id`).raw().all()).toEqual([
      ['collect_cash', 125, 987, null, null], ['incubate_2', 5, 2, 1234, null],
      ['unrecognized', 0, 2, null, null], ['__protected_empty_board', 0, 0, null, null],
    ]);
    expect(db.prepare('SELECT COUNT(*) FROM tx_log').pluck().get()).toBe(0);
  } finally { db.close(); }
});

it('0042 starts existing chest progress at the old personal best and keeps earned rewards', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0042')) execFile(db, file);
    // The streak clock was shifted to day 7 after a payment on day 8.
    db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms,quest_streak,quest_streak_best,last_quest_claim_at_ms)
      VALUES ('returning',1,1,2,14,604800001), ('fresh',1,1,0,0,0);
      INSERT INTO tx_log(user_id,reason,created_at_ms) VALUES
        ('returning','quest:daily',1),('returning','admin:reset',2),
        ('returning','quest:daily',691200001),('returning','quest:daily',691200002),
        ('returning','quest:daily',777600001);
      INSERT INTO daily_quests(user_id,day_key,slot,quest_id,baseline,target,claimed_at_ms)
        VALUES ('returning','1970-01-09',0,'feed_3',0,3,691200001),
               ('returning','1970-01-12',1,'hatch_1',0,1,NULL),
               ('returning','1970-01-11',0,'feed_3',0,3,864000001);`);
    execFile(db, '0042_cumulative_quest_chests.sql');
    expect(db.prepare('SELECT quest_streak, quest_streak_best, quest_chest_days FROM users ORDER BY discord_id').raw().all())
      .toEqual([[0, 0, 0], [2, 14, 14]]);
    expect(db.prepare('SELECT user_id, day_key FROM quest_chest_dates ORDER BY day_key').raw().all()).toEqual([
      ['returning', '1970-01-09'], ['returning', '1970-01-10'], ['returning', '1970-01-11'],
    ]);
    expect(db.prepare('SELECT COUNT(*) FROM tx_log').pluck().get()).toBe(5);
  } finally { db.close(); }
});

it.each([[690, 690, 694], [693, 690, 694], [694, 690, 695], [700, 690, 701], [693, 694, 695]])(
  '0041 applied during season %i with recorded season %i schedules season %i and preserves earned rewards', (installed, recorded, first) => {
    const db = new Database(':memory:');
    try {
      for (const file of sqlFiles.filter(f => f < '0041')) execFile(db, file);
      db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms) VALUES ('p',1,1);
        INSERT INTO season_progress(user_id,season_index,created_at_ms,badge_at_ms) VALUES ('p',689,1,5),('p',${recorded},2,NULL);
        INSERT INTO season_claims(user_id,season_index,rung,claimed_at_ms) VALUES ('p',689,2,4);`);
      db.function('unixepoch', (_: string) => installed * 2592000 + 12 * 3600);
      execFile(db, '0041_keeper_season_badge.sql');
      expect(db.prepare('SELECT first_season FROM keeper_release WHERE id=1').pluck().get()).toBe(first);
      expect(db.prepare('SELECT badge_at_ms, keeper_days, keeper_day, keeper_actions FROM season_progress ORDER BY season_index').raw().all())
        .toEqual([[5, 0, null, 0], [null, 0, null, 0]]);
      expect(db.prepare('SELECT rung, claimed_at_ms FROM season_claims').raw().all()).toEqual([[2, 4]]);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally { db.close(); }
  },
);

it('0037 admits existing parks at the migration instant regardless of historical clock skew', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0037')) execFile(db, file);
    db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms) VALUES ('original',4,4),('reset',5,5);
      INSERT INTO tx_log(user_id,reason,created_at_ms) VALUES ('reset','admin:reset',23),('reset','admin:reset',21);`);
    db.function('unixepoch', (_precision: string) => 0.012);
    execFile(db, '0037_food_order_park_boundary.sql');
    expect(db.prepare('SELECT discord_id, food_orders_after_ms, cash FROM users ORDER BY discord_id').raw().all())
      .toEqual([['original',12,500],['reset',12,500]]);
  } finally { db.close(); }
});

it('0035 preserves earned shopping points, claims and badges and counts only current-park paid orders today', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0035')) execFile(db, file);
    db.function('unixepoch', () => 86401n);
    db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms) VALUES ('u',0,0),('reset',0,0),('prior',0,0),('mythic',0,0),('partial',0,0),('unopened',0,0),('zero',0,0);
      INSERT INTO user_stats(user_id,stat,value) VALUES ('u','shop_purchases',12),('partial','shop_purchases',1),('reset','shop_purchases',1),('prior','shop_purchases',1),('unopened','shop_purchases',1),('zero','shop_purchases',1),('mythic','shop_purchases',1);
      INSERT INTO season_progress(user_id,season_index,baselines,badge_at_ms,created_at_ms)
        VALUES ('u',0,'{"shop_purchases":5,"trades_completed":1}',42,0),('reset',0,'{}',NULL,0),('prior',0,'{}',NULL,0),('partial',0,'{}',NULL,0),('zero',0,'{"shop_purchases":1}',NULL,0),('mythic',0,'{}',NULL,0);
      INSERT INTO season_claims(user_id,season_index,rung,claimed_at_ms) VALUES ('u',0,0,41);
      WITH RECURSIVE prior(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM prior WHERE n < 11)
      INSERT INTO tx_log(user_id,reason,created_at_ms,cash_delta) SELECT 'u','shop-food:ferns:1',100,-10 FROM prior;
      INSERT INTO tx_log(user_id,reason,created_at_ms,cash_delta,shards_delta) VALUES
        ('partial','shop-food:ferns:1',86399000,-10,0),('partial','shop-food:ferns:1',86400000,-10,0),
        ('unopened','shop-egg:common',86400000,-50,0),('zero','shop-egg:common',86400000,-50,0),
        ('u','shop-egg:common',86400000,-50,0),('reset','shop-food:ferns:1',86400000,-10,0),
        ('reset','admin:reset',86400000,0,0),('prior','shop-food:ferns:1',86399999,-10,0),
        ('prior','shop-egg:common',86400000,0,0),('mythic','mythic:indoraptor',86400000,0,-500);`);
    execFile(db, '0035_daily_shop_season_credit.sql');
    expect(db.prepare("SELECT value FROM user_stats WHERE stat='shop_season_credits' AND user_id='u'").pluck().get()).toBe(12);
    expect(db.prepare("SELECT baselines,badge_at_ms FROM season_progress WHERE user_id='u'").raw().get())
      .toEqual(['{"shop_purchases":5,"trades_completed":1,"shop_season_credits":5}',42]);
    expect(db.prepare("SELECT claimed_at_ms FROM season_claims").pluck().get()).toBe(41);
    expect(db.prepare("SELECT discord_id,last_shop_credit_day FROM users ORDER BY discord_id").raw().all())
      .toEqual([['mythic',1],['partial',null],['prior',null],['reset',null],['u',1],['unopened',null],['zero',null]]);
  } finally { db.close(); }
});

it('0036 grandfathers the collection score and only marks a previously credited paying day', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0036')) execFile(db, file);
    db.function('unixepoch', () => 86401n);
    db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms) VALUES ('paid',0,0),('reset',0,0),('zero',0,0),('unopened',0,0);
      INSERT INTO user_stats(user_id,stat,value) VALUES ('paid','income_collections',12),('reset','income_collections',1),('zero','income_collections',1),('unopened','income_collections',1);
      INSERT INTO season_progress(user_id,season_index,baselines,created_at_ms) VALUES ('paid',0,'{"income_collections":5}',0),('reset',0,'{}',0),('zero',0,'{"income_collections":1}',0);
      WITH RECURSIVE prior(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM prior WHERE n < 11)
      INSERT INTO tx_log(user_id,reason,created_at_ms,cash_delta) SELECT 'paid','collect',100,10 FROM prior;
      INSERT INTO tx_log(user_id,reason,created_at_ms,cash_delta) VALUES ('paid','collect',86400000,100),('reset','collect',86400000,100),('reset','admin:reset',86300000,0),('reset','collect',86310000,100),('zero','collect',86400000,50),('unopened','collect',86400000,50);`);
    execFile(db, '0036_daily_collection_season_credit.sql');
    expect(db.prepare("SELECT value FROM user_stats WHERE user_id='paid' AND stat='collection_season_credits'").pluck().get()).toBe(12);
    expect(db.prepare("SELECT json_extract(baselines,'$.collection_season_credits') FROM season_progress WHERE user_id='paid'").pluck().get()).toBe(5);
    expect(db.prepare("SELECT discord_id,last_collection_credit_day FROM users ORDER BY discord_id").raw().all())
      .toEqual([['paid',1],['reset',null],['unopened',null],['zero',null]]);
  } finally { db.close(); }
});

it('ignores pre-baseline receipts when the clock rewinds after a later credited day', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0035')) execFile(db, file);
    db.function('unixepoch', () => 86401n);
    db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms) VALUES ('rewind',0,0);
      INSERT INTO user_stats(user_id,stat,value) VALUES ('rewind','shop_purchases',2),('rewind','income_collections',2);
      INSERT INTO season_progress(user_id,season_index,baselines,created_at_ms)
        VALUES ('rewind',0,'{"shop_purchases":1,"income_collections":1}',86400000);
      INSERT INTO tx_log(user_id,reason,created_at_ms,cash_delta) VALUES
        ('rewind','shop-egg:common',86400000,-10),('rewind','collect',86400000,10),
        ('rewind','shop-egg:common',172800000,-10),('rewind','collect',172800000,10);`);
    execFile(db, '0035_daily_shop_season_credit.sql');
    execFile(db, '0036_daily_collection_season_credit.sql');
    expect(db.prepare('SELECT last_shop_credit_day,last_collection_credit_day FROM users').raw().get()).toEqual([null,null]);
  } finally { db.close(); }
});

it('0032 freezes existing storage at cutover and leaves housed clocks intact', () => {
  const db = new Database(':memory:');
  try {
    for (const file of sqlFiles.filter(f => f < '0032')) execFile(db, file);
    db.function('unixepoch', (_precision: string) => 12.345);
    db.exec(`INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms) VALUES ('u',0,0);
      INSERT INTO lots(user_id,type,kind,name) VALUES ('u','paddock','herbivore_paddock','P');
      INSERT INTO dinos(user_id,species_id,last_fed_at_ms,hatched_at_ms,lot_id)
      VALUES ('u','triceratops',1200,0,NULL), ('u','triceratops',1200,0,1), ('u','triceratops',13000,0,NULL);`);
    execFile(db, '0032_paused_hunger.sql');
    expect(db.prepare('SELECT stored_hunger_age_ms,last_fed_at_ms FROM dinos ORDER BY id').raw().all())
      .toEqual([[11145, 1200], [0, 1200], [0, 13000]]);
  } finally { db.close(); }
});

describe('0031 first-hatch eligibility', () => {
  it('leaves existing parks outside the new-player grant', () => {
    const db = new Database(':memory:');
    try {
      for (const file of sqlFiles.filter(f => f < '0031')) execFile(db, file);
      db.exec("INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms) VALUES ('existing',0,0)");
      execFile(db, '0031_first_hatch_paddock.sql');
      expect(db.prepare("SELECT starter_paddock, cash FROM users WHERE discord_id='existing'").get())
        .toEqual({ starter_paddock: null, cash: 500 });
    } finally { db.close(); }
  });
});

describe('0029 UTC trade credit cutover', () => {
  it('carries over only real movements on both retained UTC days and preserves earned stats', () => {
    const db = new Database(':memory:');
    try {
      for (const file of sqlFiles.filter(f => f < '0029')) execFile(db, file);
      const day = 20_000, midnight = day * 86_400_000;
      db.function('unixepoch', () => BigInt(midnight / 1000 + 60));
      for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g'])
        db.prepare('INSERT INTO users(discord_id,last_collect_at_ms,created_at_ms) VALUES (?,0,0)').run(id);
      db.exec("INSERT INTO user_stats(user_id,stat,value) VALUES ('b','trades_completed',11)");
      const side = (cash: number, foods: Record<string, number> = {}, eggIds: number[] = []) =>
        JSON.stringify({ dinoIds: [], eggIds, cash, foods });
      const add = db.prepare("INSERT INTO trades(from_user,to_user,offer,request,status,created_at_ms,resolved_at_ms) VALUES ('b',?,?,?, ?,?,?)");
      add.run('a', side(1), side(0), 'accepted', midnight - 2, midnight);
      add.run('a', side(1), side(0), 'accepted', midnight, midnight + 1);
      add.run('c', side(1, { fish: 3 }), side(1, { ferns: 3 }), 'accepted', midnight, midnight);
      add.run('d', side(2, { fish: 1 }), side(2, { fish: 1 }), 'accepted', midnight, midnight);
      add.run('e', side(3), side(0), 'accepted', midnight - 2, midnight - 1);
      add.run('f', side(3), side(0), 'accepted', midnight - 86_400_002, midnight - 86_400_001);
      add.run('f', side(3), side(0), 'declined', midnight, midnight);
      add.run('g', side(0), side(0, {}, [1]), 'accepted', midnight, midnight);
      execFile(db, '0029_daily_trade_credit_pairs.sql');
      expect(db.prepare('SELECT day,first_user,second_user FROM trade_credit_pairs ORDER BY first_user,second_user').all())
        .toEqual([{ day, first_user: 'a', second_user: 'b' }, { day, first_user: 'b', second_user: 'c' }, { day: day - 1, first_user: 'b', second_user: 'e' }, { day, first_user: 'b', second_user: 'g' }]);
      expect(db.prepare("SELECT value FROM user_stats WHERE user_id='b'").pluck().get()).toBe(11);
    } finally { db.close(); }
  });
});

describe('0028 world news attempt day', () => {
  it.each(['finished', 'interrupted', 'future', 'yesterday'] as const)(
    'preserves server settings and accounts for a %s legacy broadcast', state => {
      const db = new Database(':memory:');
      try {
        for (const file of sqlFiles.filter(f => f < '0028')) execFile(db, file);
        db.function('unixepoch', () => 1_728_003_600n);
        db.exec("INSERT INTO guild_settings(guild_id, world_broadcast, notify_channel_id) VALUES ('on',1,'news'),('off',0,'other'),('unset',1,NULL)");
        const today = db.prepare('SELECT unixepoch() / 86400').pluck().get() as number;
        const midnight = today * 86_400_000;
        const handled = state === 'finished' ? midnight : state === 'yesterday' ? midnight - 1 : null;
        db.prepare("INSERT INTO timers(kind,user_id,ref_id,fires_at_ms,handled_at_ms) VALUES ('world_broadcast','0',0,?,?)")
          .run(state === 'future' ? midnight + 86_400_000 : midnight - 1, handled);
        execFile(db, '0028_world_news_attempt_day.sql');
        expect(db.prepare('SELECT world_news_attempt_day FROM guild_settings WHERE guild_id=?').pluck().get('on'))
          .toBe(state === 'interrupted' || state === 'finished' ? today : null);
        db.exec("UPDATE guild_settings SET world_broadcast=1,notify_channel_id='new' WHERE guild_id='off'");
        const cutoff = state === 'interrupted' || state === 'finished' ? today : null;
        expect(db.prepare('SELECT world_news_attempt_day FROM guild_settings WHERE guild_id != ?').pluck().all('on')).toEqual([cutoff, cutoff]);
        expect(db.prepare('SELECT world_broadcast,notify_channel_id FROM guild_settings WHERE guild_id=?').get('on'))
          .toEqual({ world_broadcast: 1, notify_channel_id: 'news' });
      } finally { db.close(); }
    });
});

describe('0027 opt-in trade listings', () => {
  it('starts existing inventory private and preserves pending offers and their original deadline', () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.pragma('foreign_keys = OFF');
      for (const file of sqlFiles.filter(f => f < '0027')) execFile(sqlite, file);
      sqlite.exec(`
        INSERT INTO users(discord_id, last_collect_at_ms, created_at_ms) VALUES ('a',0,0),('b',0,0);
        INSERT INTO dinos(user_id,species_id,last_fed_at_ms,hatched_at_ms) VALUES ('b','triceratops',0,0);
        INSERT INTO eggs(user_id,rarity,source,obtained_at_ms) VALUES ('b','rare','shop',0);
        INSERT INTO food_inventory(user_id,food_id,qty) VALUES ('b','fish',7);
      `);
      const offer = JSON.stringify({ dinoIds: [], eggIds: [], foods: {}, cash: 99 });
      const request = JSON.stringify({ dinoIds: [1], eggIds: [1], foods: { fish: 3 }, cash: 0 });
      sqlite.prepare("INSERT INTO trades(from_user,to_user,offer,request,status,created_at_ms) VALUES ('a','b',?,?,'pending',123)").run(offer, request);
      sqlite.pragma('foreign_keys = ON');
      execFile(sqlite, '0027_opt_in_trade_listings.sql');
      expect(sqlite.prepare('SELECT trade_listed FROM dinos').pluck().get()).toBe(0);
      expect(sqlite.prepare('SELECT trade_listed FROM eggs').pluck().get()).toBe(0);
      expect(sqlite.prepare('SELECT qty, listed_qty FROM food_inventory').get()).toEqual({ qty: 7, listed_qty: 0 });
      expect(sqlite.prepare('SELECT offer, request, status, created_at_ms FROM trades').get())
        .toEqual({ offer, request, status: 'pending', created_at_ms: 123 });
      expect(sqlite.pragma('foreign_key_check')).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});

describe('0001 diet food types migration', () => {
  it('refunds generic food as cash with a ledger row and drops the column', () => {
    const db = new Database(':memory:');
    execFile(db, sqlFiles[0]);                    // 0000 baseline
    db.prepare(`INSERT INTO users (discord_id, cash, food, last_collect_at_ms, created_at_ms)
                VALUES ('u1', 500, 35, 0, 0)`).run();
    execFile(db, sqlFiles[1]);                    // 0001 under test
    const u = db.prepare(`SELECT cash FROM users WHERE discord_id = 'u1'`).get() as { cash: number };
    expect(u.cash).toBe(500 + 350);
    const cols = db.prepare(`SELECT name FROM pragma_table_info('users')`).all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).not.toContain('food');
    const log = db.prepare(`SELECT * FROM tx_log WHERE reason = 'food-refund:migration'`).get() as
      { cash_delta: number; food_delta: number };
    expect(log.cash_delta).toBe(350);
    expect(log.food_delta).toBe(-35);
  });
  it('converts pending trade food to cash and reshapes all trade sides', () => {
    const db = new Database(':memory:');
    execFile(db, sqlFiles[0]);
    db.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('a', 0, 0), ('b', 0, 0)`).run();
    const side = (cash: number, food: number) => JSON.stringify({ dinoIds: [], eggIds: [], cash, food });
    db.prepare(`INSERT INTO trades (from_user, to_user, offer, request, status, created_at_ms)
                VALUES ('a', 'b', ?, ?, 'pending', 0)`).run(side(100, 5), side(0, 20));
    db.prepare(`INSERT INTO trades (from_user, to_user, offer, request, status, created_at_ms)
                VALUES ('a', 'b', ?, ?, 'accepted', 0)`).run(side(0, 7), side(0, 0));
    execFile(db, sqlFiles[1]);
    const rows = db.prepare(`SELECT offer, request, status FROM trades ORDER BY id`).all() as
      Array<{ offer: string; request: string; status: string }>;
    expect(JSON.parse(rows[0].offer)).toEqual({ dinoIds: [], eggIds: [], cash: 150, foods: {} });
    expect(JSON.parse(rows[0].request)).toEqual({ dinoIds: [], eggIds: [], cash: 200, foods: {} });
    expect(JSON.parse(rows[1].offer)).toEqual({ dinoIds: [], eggIds: [], cash: 0, foods: {} });  // resolved: no cash bump
  });
  it('creates food_inventory with a non-negative qty check', () => {
    const db = new Database(':memory:');
    execFile(db, sqlFiles[0]); execFile(db, sqlFiles[1]);
    db.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    db.prepare(`INSERT INTO food_inventory (user_id, food_id, qty) VALUES ('u1', 'ferns', 5)`).run();
    expect(() => db.prepare(`UPDATE food_inventory SET qty = -1`).run()).toThrow();
    expect(() => db.prepare(`INSERT INTO food_inventory (user_id, food_id, qty) VALUES ('u1', 'ferns', 1)`).run())
      .toThrow();                                  // PK (user_id, food_id)
  });
});

// The block above replays the raw SQL statement-by-statement (each PRAGMA takes
// effect, FK enforcement defaults off) — it verifies the SQL logic but NOT the
// path the bot actually runs. drizzle's migrator wraps the whole migration in a
// transaction, where `PRAGMA foreign_keys=OFF` is a no-op, so a populated DB
// with FK enforcement on fails on `DROP TABLE users`. This exercises that path.
describe('0001 via the real drizzle migrator (production path)', () => {
  it('applies 0001 to a populated 0000 database without a foreign-key failure', () => {
    // Reach the 0000 schema through a scratch folder holding only that migration,
    // seed a user + a child dino (the FK that blocks the table drop), then run the
    // real migrateDb so drizzle applies 0001 exactly as the bot does at startup.
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    const zero = readdirSync(DRIZZLE).filter((f) => f.startsWith('0000') && f.endsWith('.sql'))[0];
    cpSync(resolve(DRIZZLE, zero), resolve(scratch, zero));
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx === 0);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');                     // production createDb sets this
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });             // apply 0000 only

    sqlite.prepare(`INSERT INTO users (discord_id, food, cash, last_collect_at_ms, created_at_ms) VALUES ('u1', 30, 500, 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms) VALUES ('u1', 'triceratops', 100, 0, 0)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();            // RED before the fix: FOREIGN KEY constraint failed on DROP TABLE users
      const cols = (sqlite.prepare(`SELECT name FROM pragma_table_info('users')`).all() as Array<{ name: string }>).map((r) => r.name);
      expect(cols).not.toContain('food');
      expect(sqlite.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='food_inventory'`).get()).toBeTruthy();
      expect((sqlite.prepare(`SELECT cash FROM users WHERE discord_id='u1'`).get() as { cash: number }).cash).toBe(500 + 300);
      expect((sqlite.prepare(`SELECT count(*) n FROM tx_log WHERE reason='food-refund:migration'`).get() as { n: number }).n).toBe(1);
      // migrateDb must leave FK enforcement ON — runtime integrity depends on it.
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0002 battle columns via the real drizzle migrator (production path)', () => {
  it('applies 0002 to a populated 0001 database and enforces the new constraints', () => {
    // Reach the 0001 schema via a scratch folder holding only migrations 0000-0001,
    // seed a parent user + child dino (FK on, as production createDb runs), then let
    // the real migrateDb apply 0002 exactly as the bot does at startup.
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig2-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    for (const f of readdirSync(DRIZZLE).filter((f) => /^000[01].*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 1);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');                   // production createDb sets this
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });           // apply 0000 + 0001 only

    sqlite.prepare(`INSERT INTO users (discord_id, cash, park_name, rating_high_water, shards, last_collect_at_ms, created_at_ms)
                    VALUES ('u1', 1234, 'Jurassic Pocket', 210, 7, 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms) VALUES ('u1', 'triceratops', 100, 0, 0)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();

      // The users rebuild (table-recreate, per the energy_nonneg CHECK) must preserve
      // pre-existing data, not just apply new-column defaults. Same recreate shape as
      // 0001 (proven safe by the '0001 ... production path' test above); this asserts
      // the copy-through of columns unrelated to 0002 as well.
      const preserved = sqlite.prepare(
        `SELECT cash, park_name, rating_high_water, shards FROM users WHERE discord_id='u1'`
      ).get() as { cash: number; park_name: string; rating_high_water: number; shards: number };
      expect(preserved.cash).toBe(1234);
      expect(preserved.park_name).toBe('Jurassic Pocket');
      // 0007 (the rating rescale) also runs on this path — migrateDb always applies the
      // full folder — so the preserved value comes back doubled. The assertion's purpose
      // is unchanged: it proves the 0002 users rebuild copies unrelated columns through
      // rather than resetting them to defaults.
      expect(preserved.rating_high_water).toBe(210 * 2);
      expect(preserved.shards).toBe(7);

      // Existing user rows pick up the new NOT NULL defaults.
      const u = sqlite.prepare(`SELECT energy, energy_updated_at_ms FROM users WHERE discord_id='u1'`).get() as
        { energy: number; energy_updated_at_ms: number };
      expect(u.energy).toBe(10);
      expect(u.energy_updated_at_ms).toBe(0);
      expect(() => sqlite.prepare(`UPDATE users SET energy = -1 WHERE discord_id='u1'`).run()).toThrow(); // energy_nonneg

      // The child dino row must still resolve against the rebuilt (renamed) users table.
      const joined = sqlite.prepare(
        `SELECT d.id FROM dinos d JOIN users u ON u.discord_id = d.user_id WHERE u.discord_id = 'u1'`
      ).all();
      expect(joined).toHaveLength(1);

      // Existing dino rows pick up battle_xp default 0.
      const d = sqlite.prepare(`SELECT battle_xp FROM dinos WHERE user_id='u1'`).get() as { battle_xp: number };
      expect(d.battle_xp).toBe(0);

      // battle_progress: insert a child row post-migration, then check PK + stars CHECK + FK.
      sqlite.prepare(`INSERT INTO battle_progress (user_id, stage_id, stars, first_cleared_at_ms, attempts)
                      VALUES ('u1', 'coastal_dig_1', 2, NULL, 1)`).run();
      expect(() => sqlite.prepare(`INSERT INTO battle_progress (user_id, stage_id) VALUES ('u1', 'coastal_dig_1')`).run())
        .toThrow();                                       // PK (user_id, stage_id)
      expect(() => sqlite.prepare(`UPDATE battle_progress SET stars = 4`).run()).toThrow();   // stars_range
      expect(() => sqlite.prepare(`INSERT INTO battle_progress (user_id, stage_id) VALUES ('ghost', 'coastal_dig_1')`).run())
        .toThrow();                                       // FK -> users.discord_id

      // eggs.source widening is TypeScript-only: 'battle' must insert with no DDL change.
      sqlite.prepare(`INSERT INTO eggs (user_id, rarity, source, obtained_at_ms) VALUES ('u1', 'rare', 'battle', 0)`).run();

      // migrateDb must leave FK enforcement ON — runtime integrity depends on it.
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0005 locked-column drop via the real drizzle migrator (production path)', () => {
  it('preserves populated dino and egg rows across the locked-column drop', () => {
    // Reach the 0004 schema (the last one that still has dinos.locked / eggs.locked) via a
    // scratch folder, seed rows through RAW pre-0005 SQL — both of them locked, so the drop is
    // exercised against a column that actually carries data — then let the real migrateDb apply
    // 0005 exactly as the bot does at startup. Seeding AFTER the migration would prove nothing:
    // the risk this test exists for is losing (or blanking) rows in the column rewrite.
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig5-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    for (const f of readdirSync(DRIZZLE).filter((f) => /^000[0-4].*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 4);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');                   // production createDb sets this
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });           // apply 0000-0004 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    const lotId = Number(sqlite.prepare(
      `INSERT INTO lots (user_id, type, kind, name) VALUES ('u1', 'paddock', 'herbivore_paddock', 'Fern Hollow')`
    ).run().lastInsertRowid);
    sqlite.prepare(`INSERT INTO dinos (user_id, lot_id, species_id, nickname, hunger, last_fed_at_ms, hatched_at_ms,
                                       via_trade, locked, battle_xp, traits)
                    VALUES ('u1', ?, 'triceratops', 'Trixie', 87, 5, 5, 1, 1, 250, '["hardy"]')`).run(lotId);
    sqlite.prepare(`INSERT INTO eggs (user_id, rarity, species_id, source, via_trade, locked, traits,
                                      obtained_at_ms, incubation_started_at_ms, hatches_at_ms)
                    VALUES ('u1', 'epic', 'stegosaurus', 'trade', 1, 1, '["swift"]', 7, 9, 11)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();

      // The columns are gone...
      const cols = (t: string) => (sqlite.prepare(`SELECT name FROM pragma_table_info('${t}')`).all() as Array<{ name: string }>)
        .map((r) => r.name);
      expect(cols('dinos')).not.toContain('locked');
      expect(cols('eggs')).not.toContain('locked');

      // ...and every surviving column kept its value. A rewrite that dropped rows, or reset
      // them to column defaults, fails here — not just on the row count.
      const dinos = sqlite.prepare(`SELECT * FROM dinos`).all() as Array<Record<string, unknown>>;
      expect(dinos).toHaveLength(1);
      expect(dinos[0]).toMatchObject({
        user_id: 'u1', lot_id: lotId, species_id: 'triceratops', nickname: 'Trixie', hunger: 87,
        last_fed_at_ms: 5, escaped_at_ms: null, via_trade: 1, battle_xp: 250, traits: '["hardy"]', hatched_at_ms: 5,
      });
      const eggs = sqlite.prepare(`SELECT * FROM eggs`).all() as Array<Record<string, unknown>>;
      expect(eggs).toHaveLength(1);
      expect(eggs[0]).toMatchObject({
        user_id: 'u1', rarity: 'epic', species_id: 'stegosaurus', source: 'trade', via_trade: 1,
        traits: '["swift"]', obtained_at_ms: 7, incubation_started_at_ms: 9, hatches_at_ms: 11,
      });

      // The dino's lot FK must still resolve — nothing was renamed out from under it.
      expect(sqlite.prepare(
        `SELECT d.id FROM dinos d JOIN lots l ON l.id = d.lot_id WHERE l.user_id = 'u1'`
      ).all()).toHaveLength(1);

      // migrateDb must leave FK enforcement ON — runtime integrity depends on it.
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0006 daily loop via the real drizzle migrator (production path)', () => {
  it('backfills veteran user_stats from existing history and defaults the new streak columns', () => {
    // Reach the 0005 schema via a scratch folder holding migrations 0000-0005, seed a parent
    // 'vet' user AND an 'other' user (trades carries FKs to both sides) plus rows across every
    // table the backfill reads from, then let the real migrateDb apply 0006 exactly as the bot
    // does at startup — this is the only path that exercises the hand-appended INSERT ... SELECT
    // backfill statements against real data, not just the additive DDL.
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig6-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    for (const f of readdirSync(DRIZZLE).filter((f) => /^000[0-5].*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 5);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');                   // production createDb sets this
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });           // apply 0000-0005 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('vet', 0, 0), ('other', 0, 0)`).run();

    // battle_progress: two cleared stages for 'vet', one not-yet-cleared (NULL excluded).
    sqlite.prepare(`INSERT INTO battle_progress (user_id, stage_id, stars, first_cleared_at_ms, attempts)
                    VALUES ('vet', 'coastal_dig_1', 3, 100, 1)`).run();
    sqlite.prepare(`INSERT INTO battle_progress (user_id, stage_id, stars, first_cleared_at_ms, attempts)
                    VALUES ('vet', 'coastal_dig_2', 2, 200, 3)`).run();
    sqlite.prepare(`INSERT INTO battle_progress (user_id, stage_id, stars, first_cleared_at_ms, attempts)
                    VALUES ('vet', 'coastal_dig_3', 0, NULL, 2)`).run();

    // lots: three facilities/paddocks built by 'vet'.
    sqlite.prepare(`INSERT INTO lots (user_id, type, kind, name) VALUES ('vet', 'paddock', 'herbivore_paddock', 'Fern Hollow')`).run();
    sqlite.prepare(`INSERT INTO lots (user_id, type, kind, name) VALUES ('vet', 'paddock', 'carnivore_paddock', 'Meat Yard')`).run();
    sqlite.prepare(`INSERT INTO lots (user_id, type, kind, name) VALUES ('vet', 'facility', 'incubator', 'Egg Room')`).run();

    // trades: one accepted (counts for both sides), one pending (does not count).
    const side = (cash: number) => JSON.stringify({ dinoIds: [], eggIds: [], cash, foods: {} });
    sqlite.prepare(`INSERT INTO trades (from_user, to_user, offer, request, status, created_at_ms)
                    VALUES ('vet', 'other', ?, ?, 'accepted', 0)`).run(side(0), side(0));
    sqlite.prepare(`INSERT INTO trades (from_user, to_user, offer, request, status, created_at_ms)
                    VALUES ('vet', 'other', ?, ?, 'pending', 0)`).run(side(0), side(0));

    // breedings: one claimed, one still pending.
    sqlite.prepare(`INSERT INTO breedings (user_id, parent_a, parent_b, rarity, started_at_ms, ready_at_ms, claimed_at_ms)
                    VALUES ('vet', 1, 2, 'common', 0, 100, 150)`).run();
    sqlite.prepare(`INSERT INTO breedings (user_id, parent_a, parent_b, rarity, started_at_ms, ready_at_ms, claimed_at_ms)
                    VALUES ('vet', 3, 4, 'rare', 0, 100, NULL)`).run();

    // expeditions: one claimed, one still out.
    sqlite.prepare(`INSERT INTO expeditions (user_id, site_id, departed_at_ms, returns_at_ms, claimed_at_ms)
                    VALUES ('vet', 'coastal_dig', 0, 100, 100)`).run();
    sqlite.prepare(`INSERT INTO expeditions (user_id, site_id, departed_at_ms, returns_at_ms, claimed_at_ms)
                    VALUES ('vet', 'coastal_dig', 0, 100, NULL)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();

      const stats = sqlite.prepare(
        "SELECT stat, value FROM user_stats WHERE user_id = 'vet' ORDER BY stat").all() as Array<{ stat: string; value: number }>;
      expect(stats).toEqual([
        { stat: 'breedings_claimed', value: 1 },
        { stat: 'breedings_started', value: 2 },
        { stat: 'expeditions_claimed', value: 1 },
        { stat: 'lots_built', value: 3 },
        { stat: 'stages_first_cleared', value: 2 },
        { stat: 'trades_completed', value: 1 },
      ]);
      const u = sqlite.prepare("SELECT quest_streak, quest_streak_best, last_quest_claim_at_ms FROM users WHERE discord_id = 'vet'").get() as Record<string, number>;
      expect(u).toEqual({ quest_streak: 0, quest_streak_best: 0, last_quest_claim_at_ms: 0 });

      // Both parties to the accepted trade get credited, not just the sender.
      const otherStats = sqlite.prepare(
        "SELECT stat, value FROM user_stats WHERE user_id = 'other' ORDER BY stat").all() as Array<{ stat: string; value: number }>;
      expect(otherStats).toEqual([{ stat: 'trades_completed', value: 1 }]);

      // migrateDb must leave FK enforcement ON — runtime integrity depends on it.
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0007 rating rescale via the real drizzle migrator (production path)', () => {
  it('doubles both stored rating columns on a populated database', () => {
    // Reach the 0006 schema via a scratch folder holding migrations 0000-0006, seed a
    // parent user AND a child dino row, then let the real migrateDb apply 0007 exactly
    // as the bot does at startup. An empty-DB run or a raw-SQL replay would pass even
    // if the journal entry were missing, which is the failure this test exists to catch.
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig7-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    for (const f of readdirSync(DRIZZLE).filter((f) => /^000[0-6].*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 6);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });          // apply 0000-0006 only

    sqlite.prepare(`INSERT INTO users (discord_id, park_rating, rating_high_water, last_collect_at_ms, created_at_ms)
                    VALUES ('u1', 300, 410, 0, 0), ('u2', 0, 0, 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms)
                    VALUES ('u1', 'triceratops', 100, 0, 0)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();
      const rows = sqlite.prepare(`SELECT discord_id, park_rating, rating_high_water FROM users ORDER BY discord_id`).all() as
        Array<{ discord_id: string; park_rating: number; rating_high_water: number }>;
      expect(rows[0]).toEqual({ discord_id: 'u1', park_rating: 600, rating_high_water: 820 });
      expect(rows[1]).toEqual({ discord_id: 'u2', park_rating: 0, rating_high_water: 0 });
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0008 world broadcast via the real drizzle migrator (production path)', () => {
  it('adds world_broadcast defaulting to false and preserves an existing notify channel', () => {
    // Reach the 0007 schema via a scratch folder holding migrations 0000-0007, seed a
    // parent user AND a child dino row (the FK migrateDb must not trip over), plus a
    // pre-existing guild_settings row, then let the real migrateDb apply 0008 exactly
    // as the bot does at startup. An empty-DB run or a raw-SQL replay would pass even
    // if the journal entry were missing (idx 8's `when` <= 0007's), which is the
    // failure this test exists to catch.
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig8-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    for (const f of readdirSync(DRIZZLE).filter((f) => /^000[0-7].*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 7);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');           // production createDb sets this
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });   // apply 0000-0007 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms)
                    VALUES ('u1', 'triceratops', 100, 0, 0)`).run();
    sqlite.prepare(`INSERT INTO guild_settings (guild_id, notify_channel_id) VALUES ('g1', 'chan1')`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();
      const rows = sqlite.prepare(`SELECT guild_id, notify_channel_id, world_broadcast FROM guild_settings`).all() as
        Array<{ guild_id: string; notify_channel_id: string; world_broadcast: number }>;
      // A row that predates the column keeps its channel and defaults world_broadcast to off.
      expect(rows).toEqual([{ guild_id: 'g1', notify_channel_id: 'chan1', world_broadcast: 0 }]);
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0009 park alerts via the real drizzle migrator (production path)', () => {
  it('adds alerts_enabled defaulting to on, creates alerts_sent, and preserves existing rows', () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig9-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    for (const f of readdirSync(DRIZZLE).filter((f) => /^000[0-8].*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 8);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });   // apply 0000-0008 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms)
                    VALUES ('u1', 'triceratops', 100, 0, 0)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();
      // A row that predates the column defaults to alerts ON.
      const users = sqlite.prepare(`SELECT discord_id, alerts_enabled FROM users`).all() as
        Array<{ discord_id: string; alerts_enabled: number }>;
      expect(users).toEqual([{ discord_id: 'u1', alerts_enabled: 1 }]);
      // The child row the FK bracket exists to protect survived.
      expect((sqlite.prepare(`SELECT COUNT(*) c FROM dinos`).get() as { c: number }).c).toBe(1);
      // alerts_sent exists and enforces its composite primary key.
      sqlite.prepare(`INSERT INTO alerts_sent (user_id, kind, ref_id, tier, fired_for_ms, sent_at_ms)
                      VALUES ('u1', 'escape', 1, 'heads_up', 500, 100)`).run();
      expect(() => sqlite.prepare(`INSERT INTO alerts_sent (user_id, kind, ref_id, tier, fired_for_ms, sent_at_ms)
                      VALUES ('u1', 'escape', 1, 'heads_up', 900, 200)`).run()).toThrow();
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0010 species_seen via the real drizzle migrator (production path)', () => {
  it('creates species_seen, enforces its key, and preserves existing rows', () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig10-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    for (const f of readdirSync(DRIZZLE).filter((f) => /^000[0-9].*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 9);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });   // apply 0000-0009 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms)
                    VALUES ('u1', 'triceratops', 100, 0, 0)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();
      // The child row the FK bracket exists to protect survived.
      expect((sqlite.prepare(`SELECT COUNT(*) c FROM dinos`).get() as { c: number }).c).toBe(1);
      sqlite.prepare(`INSERT INTO species_seen (user_id, species_id, first_at_ms)
                      VALUES ('u1', 'triceratops', 500)`).run();
      expect(() => sqlite.prepare(`INSERT INTO species_seen (user_id, species_id, first_at_ms)
                      VALUES ('u1', 'triceratops', 900)`).run()).toThrow();
      // The FK is real: an unknown owner is rejected.
      expect(() => sqlite.prepare(`INSERT INTO species_seen (user_id, species_id, first_at_ms)
                      VALUES ('nobody', 'triceratops', 500)`).run()).toThrow();
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0011 landmark tier via the real drizzle migrator (production path)', () => {
  it('adds landmark_tier defaulting to 0 and preserves existing rows', () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig11-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    for (const f of readdirSync(DRIZZLE).filter((f) => /^00(0[0-9]|10).*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 10);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });   // apply 0000-0010 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms)
                    VALUES ('u1', 'triceratops', 100, 0, 0)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();
      const rows = sqlite.prepare(`SELECT discord_id, landmark_tier FROM users`).all();
      expect(rows).toEqual([{ discord_id: 'u1', landmark_tier: 0 }]);
      expect((sqlite.prepare(`SELECT COUNT(*) c FROM dinos`).get() as { c: number }).c).toBe(1);
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0012 park showcase via the real drizzle migrator (production path)', () => {
  it('adds motto and featured_dino_id and preserves existing rows', () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig12-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    // The regex and the journal filter must widen together. Copy-pasting 0011's
    // /^00(0[0-9]|10).*\.sql$/ here would omit 0011 from the scratch folder while every
    // assertion below still passed — green for the wrong reason, against a 0010 baseline.
    for (const f of readdirSync(DRIZZLE).filter((f) => /^00(0[0-9]|1[01]).*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 11);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });   // apply 0000-0011 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms)
                    VALUES ('u1', 'triceratops', 100, 0, 0)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();
      const rows = sqlite.prepare(`SELECT discord_id, motto, featured_dino_id FROM users`).all();
      expect(rows).toEqual([{ discord_id: 'u1', motto: '', featured_dino_id: null }]);
      expect((sqlite.prepare(`SELECT COUNT(*) c FROM dinos`).get() as { c: number }).c).toBe(1);
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
      // No foreign key on featured_dino_id: an id naming no dino must be storable, because
      // a featured dino can be sold at any time and nothing sweeps the column.
      expect(() => sqlite.prepare(`UPDATE users SET featured_dino_id = 9999 WHERE discord_id = 'u1'`).run())
        .not.toThrow();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0013 duels via the real drizzle migrator (production path)', () => {
  it('adds duel_rating and duel_squad, creates duels, and preserves existing rows', () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig13-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    // The regex and the journal filter must widen together. Copy-pasting 0012's
    // /^00(0[0-9]|1[01]).*\.sql$/ here would omit 0012 from the scratch folder while
    // every assertion below still passed — green for the wrong reason, against a
    // 0011 baseline.
    for (const f of readdirSync(DRIZZLE).filter((f) => /^00(0[0-9]|1[0-2]).*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 12);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });   // apply 0000-0012 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u2', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms)
                    VALUES ('u1', 'triceratops', 100, 0, 0)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();
      // Existing rows pick up the defaults rather than NULL: every reader in src/
      // treats duel_squad as an array and duel_rating as a number.
      const rows = sqlite.prepare(`SELECT discord_id, duel_rating, duel_squad FROM users ORDER BY discord_id`).all();
      expect(rows).toEqual([
        { discord_id: 'u1', duel_rating: 1000, duel_squad: '[]' },
        { discord_id: 'u2', duel_rating: 1000, duel_squad: '[]' },
      ]);
      expect((sqlite.prepare(`SELECT COUNT(*) c FROM dinos`).get() as { c: number }).c).toBe(1);
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
      // The log is real and two-sided.
      sqlite.prepare(`INSERT INTO duels (challenger_id, defender_id, mode, result, elo_delta, created_at_ms)
                      VALUES ('u1', 'u2', 'ghost', 'win', 16, 0)`).run();
      expect((sqlite.prepare(`SELECT COUNT(*) c FROM duels`).get() as { c: number }).c).toBe(1);
      // Both sides carry a real foreign key to users: a duel naming nobody is not a
      // state the game can reach, unlike featured_dino_id, which deliberately has none.
      expect(() => sqlite.prepare(`INSERT INTO duels (challenger_id, defender_id, mode, result, elo_delta, created_at_ms)
                                   VALUES ('u1', 'nobody', 'ghost', 'win', 16, 0)`).run()).toThrow();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0014 legacy rank best via the real drizzle migrator (production path)', () => {
  it('adds legacy_rank_best defaulting to 0 and preserves existing rows', () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig14-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    // The regex and the journal filter must widen together.
    for (const f of readdirSync(DRIZZLE).filter((f) => /^00(0[0-9]|1[0-3]).*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 13);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });   // apply 0000-0013 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms)
                    VALUES ('u1', 'triceratops', 100, 0, 0)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();
      const rows = sqlite.prepare(`SELECT discord_id, legacy_rank_best FROM users`).all();
      expect(rows).toEqual([{ discord_id: 'u1', legacy_rank_best: 0 }]);
      expect((sqlite.prepare(`SELECT COUNT(*) c FROM dinos`).get() as { c: number }).c).toBe(1);
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0015 season track via the real drizzle migrator (production path)', () => {
  it('creates both season tables and preserves existing rows', () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig15-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    // The regex and the journal filter must widen together.
    for (const f of readdirSync(DRIZZLE).filter((f) => /^00(0[0-9]|1[0-4]).*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 14);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });   // apply 0000-0014 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms)
                    VALUES ('u1', 'triceratops', 100, 0, 0)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();
      sqlite.prepare(`INSERT INTO season_progress (user_id, season_index, baselines, head_start, created_at_ms)
                      VALUES ('u1', 689, '{}', 0, 0)`).run();
      sqlite.prepare(`INSERT INTO season_claims (user_id, season_index, rung, claimed_at_ms)
                      VALUES ('u1', 689, 0, 0)`).run();
      // badge_at_ms is nullable: a season in progress has no badge yet.
      expect(sqlite.prepare(`SELECT badge_at_ms FROM season_progress`).all())
        .toEqual([{ badge_at_ms: null }]);
      expect((sqlite.prepare(`SELECT COUNT(*) c FROM dinos`).get() as { c: number }).c).toBe(1);
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0016 season hint high water via the real drizzle migrator (production path)', () => {
  it('adds hinted_rung defaulting to -1 and preserves an existing season_progress row', () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig16-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    // The regex and the journal filter must widen together.
    for (const f of readdirSync(DRIZZLE).filter((f) => /^00(0[0-9]|1[0-5]).*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 15);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });   // apply 0000-0015 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms)
                    VALUES ('u1', 'triceratops', 100, 0, 0)`).run();
    // Existing pre-0016 row: no hinted_rung column yet at insert time.
    sqlite.prepare(`INSERT INTO season_progress (user_id, season_index, baselines, head_start, created_at_ms)
                    VALUES ('u1', 689, '{}', 0, 0)`).run();

    try {
      expect(() => migrateDb(db)).not.toThrow();
      expect(sqlite.prepare(`SELECT hinted_rung FROM season_progress WHERE user_id = 'u1'`).all())
        .toEqual([{ hinted_rung: -1 }]);
      expect((sqlite.prepare(`SELECT COUNT(*) c FROM dinos`).get() as { c: number }).c).toBe(1);
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0018 read indexes via the real drizzle migrator (production path)', () => {
  it('creates every index on a populated DB, keeps timers_due partial, and the planner uses them', () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig18-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    // The regex and the journal filter must widen together.
    for (const f of readdirSync(DRIZZLE).filter((f) => /^00(0[0-9]|1[0-7]).*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 17);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });   // apply 0000-0017 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO dinos (user_id, species_id, hunger, last_fed_at_ms, hatched_at_ms)
                    VALUES ('u1', 'triceratops', 100, 0, 0)`).run();
    sqlite.prepare(`INSERT INTO tx_log (user_id, reason, created_at_ms) VALUES ('u1', 'old-shop-charge', 1)`).run();
    sqlite.prepare(`INSERT INTO user_guilds (user_id, guild_id, last_seen_at_ms) VALUES ('u1', 'old-guild', 0)`).run();
    sqlite.prepare(`INSERT INTO alerts_sent (user_id, kind, ref_id, tier, fired_for_ms, sent_at_ms) VALUES ('u1', 'income_cap', 0, '', 7, 8)`).run();
    // One handled and one live timer: the partial index must contain only the live one.
    sqlite.prepare(`INSERT INTO timers (kind, user_id, ref_id, fires_at_ms, handled_at_ms)
                    VALUES ('alert_sweep', '0', 0, 10, 5)`).run();
    sqlite.prepare(`INSERT INTO timers (kind, user_id, ref_id, fires_at_ms, handled_at_ms)
                    VALUES ('alert_sweep', '0', 0, 20, NULL)`).run();

    // Before/after, so this case cannot pass vacuously: at 0017 the schema's ONLY index is the
    // daily-quests uniqueness constraint. If a future edit moves these indexes into an earlier
    // migration, this assertion fails rather than the test quietly proving nothing.
    const before = (sqlite.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    ).all() as Array<{ name: string }>).map((r) => r.name);
    expect(before).toEqual(['daily_quests_user_day_slot']);

    try {
      expect(() => migrateDb(db)).not.toThrow();

      // migrateDb always runs against the real drizzle/ folder at HEAD, not a pinned snapshot,
      // so this list necessarily grows as later migrations add their own indexes — tx_log_reverses
      // is 0019's, not 0018's. Widen it here rather than scoping this test to a frozen folder.
      const names = (sqlite.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      ).all() as Array<{ name: string }>).map((r) => r.name);
      expect(names).toEqual([
        'attractions_user',
        'breedings_user_claimed',
        'daily_quests_user_day_slot',
        'dinos_lot',
        'dinos_user_lot',
        'duel_answers_expiry',
        'eggs_user',
        'expeditions_user_claimed',
        'hatch_receipts_expiry',
        'hatch_receipts_park',
        'lots_user',
        'owner_actions_expiry',
        'owner_actions_park',
        'park_tour_shares_user',
        'personal_duels_user',
        'practice_defender',
        'practice_expiry',
        'season_progress_season_user',
        'timer_runs_slot_unique',
        'timers_due',
        'trades_status_from',
        'trades_status_to',
        'tx_log_park_proof',
        'tx_log_purchase_message',
        'tx_log_reset',
        'tx_log_reverses',
        'tx_log_user',
        'user_guilds_guild',
      ]);

      expect(sqlite.prepare(`SELECT reason, purchase_message_id, purchased_egg_id FROM tx_log WHERE user_id = 'u1'`).all())
        .toEqual([{ reason: 'old-shop-charge', purchase_message_id: null, purchased_egg_id: null }]);

      expect(sqlite.prepare(`SELECT * FROM leaderboard_members`).all()).toEqual([]);
      expect(sqlite.prepare(`SELECT * FROM park_tour_shares`).all()).toEqual([]);
      expect(sqlite.prepare(`SELECT user_id FROM user_guilds WHERE guild_id = 'old-guild'`).get()).toEqual({ user_id: 'u1' });

      expect(sqlite.prepare(`SELECT fired_for_ms, sent_at_ms, delivery_state, attempts FROM alerts_sent WHERE user_id = 'u1'`).get())
        .toEqual({ fired_for_ms: 7, sent_at_ms: 8, delivery_state: 'legacy', attempts: 0 });

      // timers_due is PARTIAL, and that is the whole point: nothing prunes handled timers, so an
      // index over every row would grow without bound while only the unhandled rows are ever read.
      // A future migration that recreates `timers` would silently drop this WHERE and pass every
      // other assertion here, so pin the clause itself.
      // Pin the whole clause, not just "a WHERE mentioning handled_at_ms": `IS NOT NULL` is the
      // semantic inversion that would empty the index of every row the scheduler actually reads,
      // and a looser match passes it happily.
      const timersSql = (sqlite.prepare(
        `SELECT sql FROM sqlite_master WHERE name = 'timers_due'`,
      ).get() as { sql: string }).sql;
      expect(timersSql).toMatch(/where\s+"?timers"?\.?"?handled_at_ms"?\s+is\s+null/i);

      // And prove the partial condition actually restricts membership: forcing the index sees
      // only the live row, not the handled one seeded above.
      expect(sqlite.prepare(
        `SELECT COUNT(*) c FROM timers INDEXED BY timers_due WHERE handled_at_ms IS NULL`,
      ).get()).toEqual({ c: 1 });

      // An index the planner declines to use is not an optimisation. Pin the two hottest reads:
      // the 30-second scheduler tick, and the per-user dino scan behind /park view.
      // These hold because nothing in src/ or scripts/ ever runs ANALYZE or PRAGMA optimize, so
      // the planner has no sqlite_stat1 and prefers the index even on a one-row fixture. Adding
      // ANALYZE to migrateDb would flip these to SCAN — correctly, for a tiny table — and would
      // mean growing the fixtures here rather than relaxing the assertions.
      const tickPlan = (sqlite.prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM timers
         WHERE handled_at_ms IS NULL AND fires_at_ms <= ? ORDER BY fires_at_ms`,
      ).all(100) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
      expect(tickPlan).toContain('timers_due');
      const receiptPlan = sqlite.prepare(
        `EXPLAIN QUERY PLAN SELECT id, reason, cash_delta, created_at_ms FROM tx_log WHERE user_id = ?
          AND (reason = 'admin:reset' OR (reason LIKE 'shop-food:%' AND cash_delta < 0))
          ORDER BY id DESC LIMIT 1`,
      ).all('u1') as Array<{ detail: string }>;
      expect(receiptPlan.map(row => row.detail).join(' ')).toContain('SEARCH tx_log USING INDEX tx_log_user');
      expect(receiptPlan.map(row => row.detail).join(' ')).not.toContain('TEMP B-TREE');
      expect(tickPlan).not.toContain('SCAN timers');

      const dinoPlan = (sqlite.prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM dinos WHERE user_id = ?`,
      ).all('u1') as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
      expect(dinoPlan).toContain('dinos_user_lot');
      expect(dinoPlan).not.toContain('SCAN dinos');

      // Purely additive: no row lost, and the FK bracket left enforcement back ON.
      expect((sqlite.prepare(`SELECT COUNT(*) c FROM dinos`).get() as { c: number }).c).toBe(1);
      expect((sqlite.prepare(`SELECT COUNT(*) c FROM timers`).get() as { c: number }).c).toBe(2);
      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0019 operator refunds via the real drizzle migrator (production path)', () => {
  it('adds reverses_id and note to a populated DB and indexes only reversal rows', () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig19-'));
    mkdirSync(resolve(scratch, 'meta'), { recursive: true });
    // The regex and the journal filter must widen together.
    for (const f of readdirSync(DRIZZLE).filter((f) => /^00(0[0-9]|1[0-8]).*\.sql$/.test(f))) {
      cpSync(resolve(DRIZZLE, f), resolve(scratch, f));
    }
    const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 18);
    writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));

    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: scratch });   // apply 0000-0018 only

    sqlite.prepare(`INSERT INTO users (discord_id, last_collect_at_ms, created_at_ms) VALUES ('u1', 0, 0)`).run();
    sqlite.prepare(`INSERT INTO tx_log (user_id, cash_delta, reason, created_at_ms)
                    VALUES ('u1', -500, 'build:paddock_plains', 10)`).run();

    // Before/after, so this case cannot pass vacuously.
    const before = (sqlite.prepare(`SELECT name FROM pragma_table_info('tx_log')`)
      .all() as Array<{ name: string }>).map((r) => r.name);
    expect(before).not.toContain('reverses_id');
    expect(before).not.toContain('note');

    try {
      expect(() => migrateDb(db)).not.toThrow();

      const cols = (sqlite.prepare(`SELECT name FROM pragma_table_info('tx_log')`)
        .all() as Array<{ name: string }>).map((r) => r.name);
      expect(cols).toContain('reverses_id');
      expect(cols).toContain('note');

      // The pre-existing row survives and reads NULL for both new columns.
      expect(sqlite.prepare(`SELECT reverses_id, note FROM tx_log WHERE id = 1`).get())
        .toEqual({ reverses_id: null, note: null });

      // The index is partial, and that is the point: an ordinary charge must not enter it.
      const idxSql = (sqlite.prepare(
        `SELECT sql FROM sqlite_master WHERE name = 'tx_log_reverses'`,
      ).get() as { sql: string }).sql;
      expect(idxSql).toMatch(/where\s+"?tx_log"?\.?"?reverses_id"?\s+is\s+not\s+null/i);

      // And the planner uses it for the double-reversal guard's exact query.
      const plan = (sqlite.prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM tx_log WHERE reverses_id = ?`,
      ).all(1) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
      expect(plan).toContain('tx_log_reverses');

      expect((sqlite.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('0024 pending park income cutover', () => {
  it('materializes the displayed legacy quote at one instant, survives retry and starts with no payout or rewards', () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'dw-mig24-'));
    const sqlite = new Database(':memory:');
    try {
      mkdirSync(resolve(scratch, 'meta'));
      const journal = JSON.parse(readFileSync(resolve(DRIZZLE, 'meta/_journal.json'), 'utf8'));
      journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < 24);
      for (const entry of journal.entries) cpSync(resolve(DRIZZLE, entry.tag + '.sql'), resolve(scratch, entry.tag + '.sql'));
      writeFileSync(resolve(scratch, 'meta/_journal.json'), JSON.stringify(journal));
      const db = drizzle(sqlite, { schema });
      migrate(db, { migrationsFolder: scratch });
      sqlite.exec(`
        INSERT INTO users(discord_id, cash, last_collect_at_ms, created_at_ms) VALUES ('a', 55, 0, 0), ('b', 88, 0, 0);
        INSERT INTO lots(id,user_id,type,kind,name) VALUES (1,'a','paddock','herbivore_paddock','Meadow');
        INSERT INTO dinos(user_id,lot_id,species_id,hunger,last_fed_at_ms,hatched_at_ms) VALUES ('a',1,'triceratops',100,0,0);
        CREATE TRIGGER interrupt_quote BEFORE UPDATE ON users
          WHEN OLD.legacy_income_until_ms IS NOT NULL AND NEW.legacy_income_until_ms IS NULL AND NEW.discord_id = 'b'
          BEGIN SELECT RAISE(ABORT,'interrupted cutover'); END;
      `);
      sqlite.function('unixepoch', { varargs: true }, () => 8 * 3600);
      expect(() => migrateDb(db)).toThrow('interrupted cutover');
      const pending = () => sqlite.prepare('SELECT discord_id,cash,pending_park_cash,income_settled_at_ms,legacy_income_until_ms FROM users ORDER BY discord_id').all();
      expect(pending()).toMatchObject([
        { pending_park_cash: 0, legacy_income_until_ms: 28_800_000 },
        { pending_park_cash: 0, legacy_income_until_ms: 28_800_000 },
      ]);
      sqlite.exec('DROP TRIGGER interrupt_quote');
      migrateDb(db);
      const banked = pending();
      expect(banked).toEqual([
        { discord_id: 'a', cash: 55, pending_park_cash: 330, income_settled_at_ms: 28_800_000, legacy_income_until_ms: null },
        { discord_id: 'b', cash: 88, pending_park_cash: 0, income_settled_at_ms: 28_800_000, legacy_income_until_ms: null },
      ]);
      migrateDb(db);
      expect(pending()).toEqual(banked);
      expect(db.select().from(schema.txLog).all()).toEqual([]);
      expect(db.select().from(schema.userStats).all()).toEqual([]);
      expect(db.select().from(schema.seasonProgress).all()).toEqual([]);
      const ctx = makeCtx({ db, nowMs: 28_800_000 });
      expect(collectIncome(ctx, 'a').amount).toBe(330);
      expect(collectIncome(ctx, 'a').amount).toBe(0);
      expect(collectIncome(ctx, 'b').amount).toBe(0);
      expect(pending()).toMatchObject([{ cash: 385, pending_park_cash: 0 }, { cash: 88, pending_park_cash: 0 }]);
      expect(db.select().from(schema.txLog).all()).toMatchObject([{ userId: 'a', cashDelta: 330, reason: 'collect' }]);
      expect(db.select().from(schema.userStats).orderBy(schema.userStats.stat).all()).toEqual([
        { userId: 'a', stat: 'income_collected', value: 330 }, { userId: 'a', stat: 'income_collections', value: 1 },
      ]);
    } finally {
      sqlite.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
