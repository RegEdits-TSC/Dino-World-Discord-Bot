import { MessageFlags, type MessageComponentInteraction } from 'discord.js';
import { routeInteraction } from '../src/core/router.js';
import { startExpedition } from '../src/modules/expeditions/service.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { createDb, initializeDb, openGameDb, migrateDb, migrationsFolder, schema, type Db } from '../src/core/db/index.js';
import { prepareDatabase } from '../src/core/db/recovery.js';
import { EconomyService } from '../src/core/economy.js';
import { eggHatchHandler } from '../src/core/notify.js';
import { Scheduler } from '../src/core/scheduler.js';
import { getOrCreateUser, openParkFromHub } from '../src/modules/park/service.js';
import { incubateEgg, hatchEgg } from '../src/modules/hatchery/service.js';
import { buyFood } from '../src/modules/shop/service.js';
import { fakeButton, fakeCommand, fakeSelect, makeCtx, newFoodOrder, testRegistry } from './harness.js';

let root: string;
let db: Db;
const source = () => join(root, 'source.db');
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dw-recovery-'));
  db = createDb(source());
  db.$client.function('unixepoch', (_precision: string) => -0.001); // cutover before this fixture opens at epoch zero
  migrateDb(db);
});
afterEach(() => {
  db.$client.close();
  rmSync(root, { recursive: true, force: true });
});

function contextFor(db: Db) {
  const base = makeCtx();
  base.db.$client.close();
  return { ...base, db, economy: new EconomyService(db), scheduler: new Scheduler(db) };
}

function snapshotRows(db: Db) {
  return [schema.users, schema.foodInventory, schema.lots, schema.dinos, schema.eggs,
    schema.trades, schema.seasonClaims, schema.timers, schema.txLog]
    .map(table => db.select().from(table).all());
}

describe('Discord controls across a fresh game', () => {
  const user = 'keeper';
  const file = () => join(root, 'fresh.db');

  it('rejects pre-wipe buttons and menus before any hooks when trip and egg IDs repeat', async () => {
    function seed(game: Db) {
      const ctx = contextFor(game);
      getOrCreateUser(ctx, user, user);
      const trip = startExpedition(ctx, user, 'coastal_dig', null);
      const egg = game.insert(schema.eggs).values({ userId: user, rarity: 'common',
        source: 'admin', obtainedAt: 0, incubationStartedAt: 0, hatchesAt: 1 }).returning().get();
      ctx.setNow(trip.returnsAt);
      return { ctx, ids: [`exp:claim:${user}:${trip.id}`, `hatch:crack:${egg.id}`] };
    }
    const previous = seed(db);
    initializeDb(file());
    const game = openGameDb(file());
    try {
      const { ctx, ids } = seed(game);
      expect(ids).toEqual(previous.ids);
      const at = game.controlsAfterMs!;
      expect(at).toBeGreaterThan(0);
      const stamp = (i: ReturnType<typeof fakeButton>, messageTime?: number) => {
        const click = i.asInteraction() as MessageComponentInteraction;
        Object.assign(click, { createdTimestamp: at + 5000 });
        Object.assign(click.message, { createdTimestamp: messageTime });
      };
      const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
      const writes = () => game.$client.prepare('SELECT total_changes()').pluck().get();
      const before = writes();
      for (const sent of [undefined, NaN, at - 1, at, at + 5001]) {
        const old = [
          ...previous.ids.map(customId => fakeButton({ user, customId })),
          fakeSelect({ user, customId: `park:build:${user}`, values: ['1'] }),
          fakeButton({ user, customId: 'removed-handler:old' }),
        ];
        for (const i of old) {
          stamp(i, sent);
          await routeInteraction(ctx, testRegistry, i.asInteraction(), hooks);
          expect(i.replyKinds).toEqual(['reply']);
          expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('Reopen') });
        }
      }
      expect(writes()).toBe(before);
      expect(hooks.preDispatch).not.toHaveBeenCalled();
      expect(hooks.postDispatch).not.toHaveBeenCalled();
      for (const customId of ids) {
        const b = fakeButton({ user, customId });
        stamp(b, at + 1);
        await routeInteraction(ctx, testRegistry, b.asInteraction());
        expect(b.replyKinds).toEqual(['update']);
      }
      expect(game.select().from(schema.dinos).all()).toHaveLength(1);
      const list = fakeCommand({ user, name: 'dino', sub: 'list' });
      await routeInteraction(ctx, testRegistry, list.asInteraction());
      expect(list.replies[0]).toHaveProperty('embeds');
    } finally { game.$client.close(); }
  });

  it('keeps the cutoff on restart and preserves unmarked existing installations', () => {
    initializeDb(file());
    const first = openGameDb(file());
    const stamp = first.controlsAfterMs;
    first.$client.close();
    const restarted = openGameDb(file());
    try { expect(restarted.controlsAfterMs).toBe(stamp); }
    finally { restarted.$client.close(); }
    const legacy = openGameDb(source());
    try { expect(legacy.controlsAfterMs).toBeUndefined(); }
    finally { legacy.$client.close(); }
  });

  it('refuses an interrupted initialization with a missing cutoff', () => {
    initializeDb(file());
    const game = openGameDb(file());
    game.delete(schema.gameControlEpoch).run();
    game.$client.close();
    expect(() => openGameDb(file())).toThrow(expect.objectContaining({ code: 'GAME_CONTROL_CUTOFF', message: expect.stringMatching(/control cutoff/) }));
  });
});

describe('database recovery', () => {
  it('captures committed WAL state and resumes a pending hatch on an isolated restore', async () => {
    const ctx = contextFor(db);
    openParkFromHub(ctx, 'keeper', 'Keeper', 0);
    getOrCreateUser(ctx, 'neighbor', 'Neighbor');
    db.$client.exec("UPDATE users SET alerts_enabled = 0 WHERE discord_id = 'keeper'");
    const lot = db.insert(schema.lots).values({ userId: 'keeper', type: 'paddock', kind: 'herbivore_paddock', name: 'West' }).returning().get();
    db.insert(schema.dinos).values({ userId: 'keeper', lotId: lot.id, speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0 }).run();
    const egg = db.insert(schema.eggs).values({ userId: 'keeper', speciesId: 'gallimimus', rarity: 'common', source: 'shop', obtainedAt: 0 }).returning().get();
    const incubating = incubateEgg(ctx, 'keeper', egg.id, null);
    const side = { dinoIds: [], eggIds: [], foods: {}, cash: 0 };
    db.insert(schema.trades).values({ fromUser: 'keeper', toUser: 'neighbor', offer: { ...side, cash: 10 }, request: side, createdAt: 0 }).run();
    db.insert(schema.seasonClaims).values({ userId: 'keeper', seasonIndex: 0, rung: 0, claimedAt: 0 }).run();
    buyFood(ctx, 'keeper', 'ferns', 2, newFoodOrder(ctx));
    const before = snapshotRows(db);
    expect(existsSync(source() + '-wal')).toBe(true);

    const backup = await prepareDatabase('backup', source(), join(root, 'backup'));
    expect(backup.players).toBe(2);
    const snapshotBytes = readFileSync(backup.path);
    buyFood(ctx, 'keeper', 'ferns', 3, newFoodOrder(ctx));
    const restored = await prepareDatabase('restore', backup.path, join(root, 'restored'));
    const candidate = createDb(restored.path);
    try {
      expect(snapshotRows(candidate)).toEqual(before);
      const resumed = contextFor(candidate);
      resumed.setNow(incubating.hatchesAt!);
      const delivered: string[] = [];
      resumed.scheduler.register('egg_hatch', eggHatchHandler({
        dmSend: async (userId) => { delivered.push(userId); },
        channelSend: async () => { throw new Error('No channel configured for this fixture'); },
      }, resumed));
      expect(await resumed.scheduler.tick(resumed.now())).toBe(1);
      expect(await resumed.scheduler.tick(resumed.now())).toBe(0);
      expect(delivered).toEqual(['keeper']);
      expect(hatchEgg(resumed, 'keeper', egg.id).species.id).toBe('gallimimus');
      expect(candidate.select().from(schema.dinos).all()).toHaveLength(2);
    } finally { candidate.$client.close(); }
    expect(db.select().from(schema.eggs).all()).toHaveLength(1);
    expect(readFileSync(backup.path)).toEqual(snapshotBytes);
  });

  it.each([
    ['orphaned dino', "PRAGMA foreign_keys=OFF; UPDATE dinos SET user_id='absent'", /foreign key/i],
    ['other owner', "UPDATE lots SET user_id='other'", /different owners/i],
    ['extra unique index', 'CREATE UNIQUE INDEX one_egg ON eggs(user_id)', /unexpected uniqueness/i],
    ['extra trigger', 'CREATE TRIGGER drift AFTER INSERT ON eggs BEGIN SELECT 1; END', /unexpected database trigger/i],
    ['missing unique index', 'DROP INDEX daily_quests_user_day_slot', /game index/i],
    ['claims without keys', `CREATE TABLE replacement AS SELECT * FROM season_claims;
      DROP TABLE season_claims; ALTER TABLE replacement RENAME TO season_claims`, /game table/i],
    ['incomplete schema', 'DROP TABLE season_claims', /game table/i],
    ['unknown migration', "UPDATE __drizzle_migrations SET hash='different'", /migration history/i],
  ] as const)('rejects %s and never publishes a candidate', async (_name, damage, expected) => {
    const ctx = contextFor(db);
    getOrCreateUser(ctx, 'keeper', 'Keeper');
    getOrCreateUser(ctx, 'other', 'Other');
    const lot = db.insert(schema.lots).values({ userId: 'keeper', type: 'paddock', kind: 'herbivore_paddock', name: 'West' }).returning().get();
    db.insert(schema.dinos).values({ userId: 'keeper', speciesId: 'triceratops', lotId: lot.id, lastFedAt: 0, hatchedAt: 0 }).run();
    db.$client.exec(damage);
    expect(db.$client.pragma('integrity_check', { simple: true })).toBe('ok');
    const out = join(root, 'candidate');
    await expect(prepareDatabase('restore', source(), out)).rejects.toThrow(expected);
    expect(existsSync(join(out, 'park.db'))).toBe(false);
  });

  it.each(['DELETE FROM trade_season_release', 'UPDATE trade_season_release SET first_season = -1',
    'INSERT INTO trade_season_release VALUES (2, 720)'])('rejects damaged trade terms at startup and restore (%s)', async damage => {
    db.$client.exec(damage);
    expect(() => openGameDb(source())).toThrow(/trade season schedule/i);
    const out = join(root, 'candidate');
    await expect(prepareDatabase('restore', source(), out)).rejects.toThrow(/trade season schedule/i);
    expect(existsSync(join(out, 'park.db'))).toBe(false);
  });

  it.each(['missing', 'repriced', 'superseded', 'malformed'])('refuses a %s opening ladder at startup and restore', async damage => {
    // Arrange damaged data before the synthetic first season. Keep the release schema and triggers intact.
    db.$client.function('unixepoch', (_now: string) => -2_592_000);
    if (damage === 'missing') db.$client.exec('DELETE FROM season_reward_ladders WHERE first_season = 0');
    else if (damage === 'malformed') db.$client.exec("UPDATE season_reward_ladders SET rungs = '[unfinished' WHERE first_season = 0");
    else if (damage === 'repriced') db.$client.exec(`UPDATE season_reward_ladders SET rungs = json_set(rungs, '$[0].rewards.cash', 1) WHERE first_season = 0`);
    else db.$client.exec(`INSERT INTO season_reward_ladders SELECT 1, json_set(rungs, '$[0].rewards.cash', 1) FROM season_reward_ladders WHERE first_season = 0`);
    expect(db.$client.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(() => openGameDb(source())).toThrow(expect.objectContaining({
      code: 'GAME_SEASON_REWARDS', message: expect.stringMatching(/published season reward schedule/i),
    }));
    const out = join(root, 'candidate');
    await expect(prepareDatabase('restore', source(), out)).rejects.toThrow(/published season reward schedule/i);
    expect(existsSync(join(out, 'park.db'))).toBe(false);
  });

  it('opens established parks, and requires explicit initialization for new persistent parks', () => {
    const path = join(root, 'new.db');
    expect(() => openGameDb(path)).toThrow(expect.objectContaining({ code: 'GAME_MISSING', message: expect.stringMatching(/missing/i) }));
    expect(existsSync(path)).toBe(false);
    writeFileSync(path + '-wal', 'fixture');
    expect(() => initializeDb(path)).toThrow(/sidecars/i);
    expect(existsSync(path)).toBe(false);
    rmSync(path + '-wal');
    initializeDb(path);
    expect(() => initializeDb(path)).toThrow(/exist/i);
    const game = openGameDb(path);
    try { expect(game.select().from(schema.users).all()).toEqual([]); }
    finally { game.$client.close(); }
    const unrelated = join(root, 'unrelated.db');
    const other = new Database(unrelated);
    other.exec('CREATE TABLE unrelated(id INTEGER PRIMARY KEY)');
    other.close();
    const original = readFileSync(unrelated);
    expect(() => openGameDb(unrelated)).toThrow(expect.objectContaining({ code: 'GAME_UNINITIALIZED', message: expect.stringMatching(/uninitialized/i) }));
    expect(readFileSync(unrelated)).toEqual(original);
  });

  it('refuses a missing source, damaged file and occupied destination', async () => {
    const missing = join(root, 'missing.db');
    await expect(prepareDatabase('backup', missing, join(root, 'absent'))).rejects.toThrow();
    expect(existsSync(missing)).toBe(false);
    const invalid = join(root, 'damaged.db');
    writeFileSync(invalid, 'not a database');
    await expect(prepareDatabase('restore', invalid, join(root, 'invalid'))).rejects.toThrow();
    expect(existsSync(join(root, 'invalid', 'park.db'))).toBe(false);
    const target = join(root, 'backup');
    const first = await prepareDatabase('backup', source(), target);
    const bytes = readFileSync(first.path);
    await expect(prepareDatabase('backup', source(), target)).rejects.toThrow(/exist/i);
    expect(readFileSync(first.path)).toEqual(bytes);
  });

  it('migrates a populated earliest-release snapshot only in the restored copy', async () => {
    const oldPath = join(root, 'original.db');
    const old = new Database(oldPath);
    const archive = join(root, 'old-backup');
    try {
      old.pragma('journal_mode = WAL');
      const first = readMigrationFiles({ migrationsFolder })[0];
      for (const statement of first.sql) old.exec(statement);
      old.exec('CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)');
      old.prepare('INSERT INTO __drizzle_migrations(hash, created_at) VALUES (?, ?)').run(first.hash, first.folderMillis);
      old.exec("INSERT INTO users(discord_id, food, cash, last_collect_at_ms, created_at_ms) VALUES ('keeper', 30, 500, 0, 0)");
      expect(() => initializeDb(' ' + oldPath)).toThrow(/whitespace/i);
      expect(() => initializeDb('file:' + oldPath)).toThrow(/filesystem path/i);
      expect(() => initializeDb(oldPath + ' /.')).toThrow(/whitespace/i);
      expect(readdirSync(root)).not.toContain('original.db ');
      expect(old.prepare('SELECT COUNT(*) FROM __drizzle_migrations').pluck().get()).toBe(1);
      const archived = await prepareDatabase('backup', oldPath, archive);
      const originalSchema = new Database(archived.path, { readonly: true });
      try {
        expect(originalSchema.prepare('SELECT food FROM users').pluck().get()).toBe(30);
        expect(originalSchema.prepare('SELECT COUNT(*) FROM __drizzle_migrations').pluck().get()).toBe(1);
      } finally { originalSchema.close(); }
      old.exec("UPDATE users SET cash = 501 WHERE discord_id = 'keeper'");
    } finally { old.close(); }
    const archivedPath = join(archive, 'park.db');
    const bytes = readFileSync(archivedPath);
    const restored = await prepareDatabase('restore', archivedPath, join(root, 'candidate'));
    const candidate = new Database(restored.path, { readonly: true });
    try {
      expect(candidate.prepare('SELECT cash FROM users').pluck().get()).toBe(800);
      expect(candidate.pragma('foreign_key_check')).toEqual([]);
    } finally { candidate.close(); }
    expect(readFileSync(archivedPath)).toEqual(bytes);
    const upgraded = openGameDb(oldPath);
    try { expect(upgraded.select().from(schema.users).get()?.cash).toBe(801); }
    finally { upgraded.$client.close(); }
  });
});
