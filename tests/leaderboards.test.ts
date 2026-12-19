import { shareId } from './leaderboard-guild.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import { makeCtx, fakeCommand, fakeButton, replyText } from './harness.js';
import { getOrCreateUser, buildLot } from '../src/modules/park/service.js';
import { recomputeRating } from '../src/modules/park/rating.js';
import { escapeAt } from '../src/core/clock.js';
import { toClockDinos } from '../src/modules/park/clock-state.js';
import { guestsPayload } from '../src/modules/guests/embeds.js';
import { attendanceOf } from '../src/modules/park/attendance.js';
import { type Metric, displayScores, topPlayers, collectionScore, playerRank, collectionScores, starScores, legacyScores } from '../src/modules/leaderboards/service.js';
import { leaderboardsModule } from '../src/modules/leaderboards/index.js';
import { schema } from '../src/core/db/index.js';
import { legacyPoints } from '../src/modules/park/ranks.js';
import { rollSeason, seasonPoints } from '../src/modules/daily/season.js';
import { track } from '../src/core/stats.js';
import type { Db } from '../src/core/db/index.js';

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx();
  for (const u of ['a', 'b', 'c']) getOrCreateUser(ctx, u, u.toUpperCase());
  ctx.economy.apply('a', { cash: 100 }, 'seed', 0);     // a: 600
  ctx.economy.apply('b', { cash: 5_000 }, 'seed', 0);   // b: 5,500
  ctx.economy.apply('c', { cash: 900 }, 'seed', 0);     // c: 1,400
});
const addDino = (user: string, speciesId: string) =>
  ctx.db.insert(schema.dinos).values({ userId: user, speciesId, hunger: 100, lastFedAt: 0, hatchedAt: 0 }).run();

describe('collectionScore', () => {
  it('sums rarity weights over distinct species', () => {
    addDino('a', 'triceratops');    // common = 1
    addDino('a', 'triceratops');    // dup — still 1 distinct
    addDino('a', 'tyrannosaurus');  // legendary = 16
    expect(collectionScore(ctx, 'a')).toBe(1 + 16);
  });
});

describe('topPlayers', () => {
  it('ranks by cash desc (global)', () => {
    const top = topPlayers(ctx, 'cash', 'global', null);
    expect(top.map((r) => r.userId)).toEqual(['b', 'c', 'a']);   // 5500, 1400, 600
    expect(top[0].value).toBe(5_500);
  });
  it('server scope only includes parks that joined that guild’s rankings', () => {
    // only a and c have interacted in guild g1
    ctx.db.insert(schema.leaderboardMembers).values({ userId: 'a', guildId: 'g1', discordJoinedAt: 100 }).run();
    ctx.db.insert(schema.leaderboardMembers).values({ userId: 'c', guildId: 'g1', discordJoinedAt: 100 }).run();
    const top = displayScores(ctx, 'cash', 'server', 'g1', new Map([['a', 100], ['c', 100]]));
    expect(top.map((r) => r.userId)).toEqual(['c', 'a']);        // b excluded (not in g1)
  });
  it('server scope with no guild returns empty (not a global ranking)', () => {
    expect(topPlayers(ctx, 'cash', 'server', null)).toEqual([]);
  });
  it('ranks by collection desc', () => {
    addDino('a', 'tyrannosaurus');  // 16
    addDino('b', 'triceratops');    // 1
    const top = topPlayers(ctx, 'collection', 'global', null);
    expect(top[0].userId).toBe('a');
  });
});

describe('/top command', () => {
  it('/top cash returns an embed ranking', async () => {
    const i = fakeCommand({ name: 'top', user: 'a', options: { metric: 'cash', scope: 'global' } });
    await leaderboardsModule.commands[0].execute(ctx, i.asChatInput());
    const payload = i.replies[0] as { embeds: Array<{ data: { description?: string } }> };
    const desc = payload.embeds[0].data.description!;
    expect(desc).toMatch(/^\*\*1\.\*\* B/);                      // b has the most cash → ranked first
    expect(desc.indexOf('B')).toBeLessThan(desc.indexOf('C'));   // b before c
    expect(desc.indexOf('C')).toBeLessThan(desc.indexOf('A'));   // c before a
  });
});

describe('leaderboards visuals', () => {
  it('/top attaches the leaderboards banner image and file together', async () => {
    // assets/images/banners/leaderboards.webp ships in the repo, so this exercises
    // the real attached path — asserting the URL without the file (or vice versa)
    // is exactly the broken-image bug this test guards against.
    const i = fakeCommand({ name: 'top', user: 'a', options: { metric: 'cash', scope: 'global' } });
    await leaderboardsModule.commands[0].execute(ctx, i.asChatInput());
    const payload = i.replies[0] as { embeds: Array<{ toJSON(): { image?: { url: string } } }>; files?: unknown[] };
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://leaderboards.webp');
    expect(payload.files).toHaveLength(1);
  });
});

describe('playerRank', () => {
  beforeEach(() => { ctx = makeCtx(); }); // discard the outer describe's pre-seeded users
  // New users start with cash 500 (schema default); apply deltas on top.
  const seed = (id: string, extraCash: number) => {
    getOrCreateUser(ctx, id, id);
    if (extraCash > 0) ctx.economy.apply(id, { cash: extraCash }, 'seed', 0);
  };
  it('ranks with the same ordering as topPlayers', () => {
    seed('a', 200); seed('b', 100); seed('c', 0);   // cash: 700 / 600 / 500
    expect(playerRank(ctx, 'cash', 'global', null, 'b')).toEqual({ rank: 2, value: 600 });
  });
  it('returns null for an unknown user', () => {
    expect(playerRank(ctx, 'cash', 'global', null, 'nobody')).toBeNull();
  });
  it('/top adds a your-rank footer when the caller is outside the shown rows', async () => {
    for (let n = 0; n < 11; n++) seed(`rich${n}`, 1_000 + n);
    seed('poorest', 0);
    const i = fakeCommand({ name: 'top', user: 'poorest', options: { metric: 'cash', scope: 'global' } });
    await leaderboardsModule.commands[0].execute(ctx, i.asChatInput());
    const embed = (i.replies[0] as { embeds: Array<{ toJSON(): { footer?: { text: string } } }> }).embeds[0].toJSON();
    expect(embed.footer?.text).toMatch(/^Your rank: #12 — /);
  });
  it('/top has no footer when the caller is in the top rows', async () => {
    seed('rich', 9_999);
    const i = fakeCommand({ name: 'top', user: 'rich', options: { metric: 'cash', scope: 'global' } });
    await leaderboardsModule.commands[0].execute(ctx, i.asChatInput());
    const embed = (i.replies[0] as { embeds: Array<{ toJSON(): { footer?: { text: string } } }> }).embeds[0].toJSON();
    expect(embed.footer).toBeUndefined();
  });
});

describe('batched score builders', () => {
  beforeEach(() => { ctx = makeCtx(); });   // discard the outer a/b/c seed

  const user = (id: string) => getOrCreateUser(ctx, id, id.toUpperCase());
  const dino = (id: string, speciesId: string) =>
    ctx.db.insert(schema.dinos).values({ userId: id, speciesId, hunger: 100, lastFedAt: 0, hatchedAt: 0 }).run();

  it('collectionScores agrees with collectionScore for every user', () => {
    user('a'); user('b');
    dino('a', 'triceratops'); dino('a', 'triceratops'); dino('a', 'tyrannosaurus');
    dino('b', 'triceratops');
    const batched = collectionScores(ctx);
    expect(batched.get('a')).toBe(collectionScore(ctx, 'a'));
    expect(batched.get('b')).toBe(collectionScore(ctx, 'b'));
    expect(batched.get('a')).toBe(1 + 16);   // distinct species only: common 1 + legendary 16
  });

  it('collectionScores omits a user with no dinos rather than scoring them 0', () => {
    user('a');
    // The caller supplies the 0 (scored() does `?? 0`); the builder reports only what it saw.
    expect(collectionScores(ctx).has('a')).toBe(false);
  });

  it('starScores sums battle stars per user', () => {
    user('a');
    ctx.db.insert(schema.battleProgress).values({ userId: 'a', stageId: 's1', stars: 3 }).run();
    ctx.db.insert(schema.battleProgress).values({ userId: 'a', stageId: 's2', stars: 2 }).run();
    expect(starScores(ctx).get('a')).toBe(5);
  });

  it('legacyScores agrees with legacyPoints for the same user', () => {
    user('a');
    ctx.db.insert(schema.speciesSeen).values({ userId: 'a', speciesId: 'triceratops', firstAt: 0 }).run();
    ctx.db.insert(schema.speciesSeen).values({ userId: 'a', speciesId: 'tyrannosaurus', firstAt: 0 }).run();
    ctx.db.insert(schema.achievementClaims).values({ userId: 'a', trackId: 't', tier: 0, claimedAt: 0 }).run();
    ctx.db.insert(schema.battleProgress).values({ userId: 'a', stageId: 's1', stars: 3 }).run();
    expect(legacyScores(ctx).get('a')).toBe(legacyPoints(ctx, 'a'));
    expect(legacyScores(ctx).get('a')).toBe(2 + 1 + 3);
  });

  // dexProgress intersects species_seen with the LIVE roster, so a retired id contributes
  // nothing. A plain row count here would inflate both dex progress and legacy points, and
  // the board would disagree with the park card that already shows the rank.
  it('legacyScores ignores a species_seen row naming a species not in the roster', () => {
    user('a');
    ctx.db.insert(schema.speciesSeen).values({ userId: 'a', speciesId: 'triceratops', firstAt: 0 }).run();
    ctx.db.insert(schema.speciesSeen).values({ userId: 'a', speciesId: 'retired-species', firstAt: 0 }).run();
    expect(legacyScores(ctx).get('a')).toBe(1);
    expect(legacyScores(ctx).get('a')).toBe(legacyPoints(ctx, 'a'));
  });

  it('scopes to the given ids, and reads nothing for an empty list', () => {
    user('a'); user('b');
    dino('a', 'triceratops'); dino('b', 'tyrannosaurus');
    expect([...collectionScores(ctx, ['a']).keys()]).toEqual(['a']);
    expect(collectionScores(ctx, []).size).toBe(0);
  });
});

// There is no query-counting precedent anywhere in this suite — this proxy is written
// from scratch. It intercepts `select` only: every read in src/ goes through
// ctx.db.select(), and inserts/updates are irrelevant to the N+1 this guards.
function countingCtx(base: ReturnType<typeof makeCtx>) {
  let queries = 0;
  const db = new Proxy(base.db, {
    get(target, prop, receiver) {
      if (prop === 'select') {
        return (...args: unknown[]) => {
          queries += 1;
          return (target.select as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as Db;
  return { ctx: { ...base, db }, queries: () => queries };
}

// `guildId` seeds exactly ONE guild member (p0) regardless of roster size — that single
// fixed membership count, against a varying total roster, is what proves a server-scoped
// board's query cost tracks neither the guild's member count nor the roster's non-member
// count (see the server-scope it.each below).
function boardOf(size: number, guildId?: string) {
  const base = makeCtx();
  for (let n = 0; n < size; n++) {
    getOrCreateUser(base, `p${n}`, `P${n}`);
    base.db.insert(schema.dinos)
      .values({ userId: `p${n}`, speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0 }).run();
    base.db.insert(schema.speciesSeen)
      .values({ userId: `p${n}`, speciesId: 'triceratops', firstAt: 0 }).run();
    base.db.insert(schema.achievementClaims)
      .values({ userId: `p${n}`, trackId: 't', tier: 0, claimedAt: 0 }).run();
    base.db.insert(schema.battleProgress)
      .values({ userId: `p${n}`, stageId: 's1', stars: 3 }).run();
  }
  if (guildId) {
    base.db.insert(schema.leaderboardMembers).values({ userId: 'p0', guildId, discordJoinedAt: 100 }).run();
  }
  return countingCtx(base);
}

describe('leaderboard query cost', () => {
  it('acknowledges a global rating request before reading the roster in a DM', async () => {
    const board = countingCtx(makeCtx());
    const command = fakeCommand({ name: 'top', user: 'viewer', options: { metric: 'rating' } });
    const result = leaderboardsModule.commands[0].execute(board.ctx, command.asChatInput());
    const atFirstAwait = { reads: board.queries(), replies: command.deferOpts.length };
    await result;
    expect(atFirstAwait).toEqual({ reads: 0, replies: 1 });
    expect(command.replies).toHaveLength(1);
    expect(board.queries()).toBe(3);
  });

  // Driven through topPlayers, NOT the /top command: the command's footer branch calls
  // playerRank, which runs scored() a second time, and that branch flips between the two
  // fixture sizes (the caller is inside the top 10 at 3 players and outside it at 30) —
  // so a command-level count would differ for a reason that is not the N+1.
  const cost = (size: number, metric: Metric) => {
    const board = boardOf(size);
    topPlayers(board.ctx, metric, 'global', null);
    return board.queries();
  };

  // Exact numbers, not just equality: a rewrite that reads every table twice would be
  // equally wasteful at both sizes and would pass an equality-only assertion.
  it.each([
    ['cash', 1],          // the candidate scan alone
    ['rating', 3],        // + lots and residents
    ['duels', 1],         // duel_rating rides on the users row — no extra read
    ['stars', 2],         // + battle_progress
    ['collection', 2],    // + dinos
    ['legacy', 4],        // + species_seen, achievement_claims, battle_progress
    ['season', 3],         // + season_progress, user_stats
    ['attendance', 4],     // + dinos, lots, attractions
  ] as const)('costs a fixed %s queries whatever the roster size', (metric, expected) => {
    expect(cost(3, metric)).toBe(expected);
    expect(cost(30, metric)).toBe(expected);
  });

  // The server path costs exactly one query more than the global case above: scored()
  // reads leaderboard_members to resolve memberIds before it can even build the users slice.
  // Both fixture sizes seed the SAME single guild member (see boardOf) — what varies is
  // only the roster's non-member count, which is what proves the extra leaderboard_members read,
  // the users slice, and the metric's own source-table read(s) all stay flat whether 1 of
  // 3 or 1 of 30 players is actually in the guild.
  const serverCost = (size: number, metric: Metric) => {
    const board = boardOf(size, 'g1');
    displayScores(board.ctx, metric, 'server', 'g1', new Map([['p0', 100]]));
    return board.queries();
  };

  it.each([
    ['cash', 2],           // leaderboard_members + the candidate scan
    ['rating', 4],
    ['duels', 2],
    ['stars', 3],          // + battle_progress
    ['collection', 3],     // + dinos
    ['legacy', 5],         // + species_seen, achievement_claims, battle_progress
    ['season', 4],          // + leaderboard_members
    ['attendance', 5],     // + dinos, lots, attractions
  ] as const)('costs a fixed %s queries for a server-scoped board whatever the roster size', (metric, expected) => {
    expect(serverCost(3, metric)).toBe(expected);
    expect(serverCost(30, metric)).toBe(expected);
  });

  // The "whatever the roster size" case above proves the count is flat, but it cannot by
  // itself prove the metric's own read is actually memberIds-SCOPED: collectionScores /
  // legacyScores / starScores cost exactly one `.select()` call whether that one member is
  // read through an inArray predicate or the whole table is read unscoped — a single query
  // either way. The one place the two genuinely diverge is an EMPTY membership: each
  // builder short-circuits to zero queries when handed `[]` (e.g. collectionScores's
  // `userIds.length ? … : []`), but a regression that passed `undefined` instead of
  // `memberIds` would still scan the whole table even then. Scoping to a guild with no
  // members at all is what actually exercises that branch.
  it.each([
    ['cash', 1],           // leaderboard_members only — no candidates, no further reads
    ['rating', 1],
    ['duels', 1],
    ['stars', 1],
    ['collection', 1],
    ['legacy', 1],
    ['season', 1],          // leaderboard_members only — both season reads short-circuit on []
    ['attendance', 1],      // leaderboard_members only — all three attendance reads short-circuit on []
  ] as const)('costs no extra %s queries for a server-scoped board with zero guild members', (metric, expected) => {
    const board = boardOf(3, 'g1');   // seeds p0 into g1 — 'g2' below has no members at all
    expect(topPlayers(board.ctx, metric, 'server', 'g2')).toEqual([]);
    expect(board.queries()).toBe(expected);
  });
});

describe('new metrics', () => {
  beforeEach(() => { ctx = makeCtx(); });

  it('ranks by legacy desc', () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    ctx.db.insert(schema.battleProgress).values({ userId: 'a', stageId: 's1', stars: 3 }).run();
    ctx.db.insert(schema.battleProgress).values({ userId: 'b', stageId: 's1', stars: 1 }).run();
    const top = topPlayers(ctx, 'legacy', 'global', null);
    expect(top.map((r) => r.userId)).toEqual(['a', 'b']);
    expect(top[0].value).toBe(3);
  });

  it('ranks by stars desc and scores an unbattled player 0 rather than NaN', () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    ctx.db.insert(schema.battleProgress).values({ userId: 'a', stageId: 's1', stars: 2 }).run();
    const top = topPlayers(ctx, 'stars', 'global', null);
    expect(top.map((r) => [r.userId, r.value])).toEqual([['a', 2], ['b', 0]]);
  });

  it('server scope still excludes users outside the guild on a new metric', () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    ctx.db.insert(schema.leaderboardMembers).values({ userId: 'a', guildId: 'g1', discordJoinedAt: 100 }).run();
    ctx.db.insert(schema.battleProgress).values({ userId: 'a', stageId: 's1', stars: 2 }).run();
    ctx.db.insert(schema.battleProgress).values({ userId: 'b', stageId: 's1', stars: 3 }).run();
    expect(displayScores(ctx, 'stars', 'server', 'g1', new Map([['a', 100]])).map((r) => r.userId)).toEqual(['a']);
  });

  it('/top legacy renders a ranking with an integer value', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    ctx.db.insert(schema.battleProgress).values({ userId: 'a', stageId: 's1', stars: 3 }).run();
    const i = fakeCommand({ name: 'top', user: 'a', options: { metric: 'legacy', scope: 'global' } });
    await leaderboardsModule.commands[0].execute(ctx, i.asChatInput());
    const embed = (i.replies[0] as { embeds: Array<{ toJSON(): { title?: string; description?: string } }> }).embeds[0].toJSON();
    expect(embed.title).toContain('Legacy');
    // Not '0.0' — only `rating` divides by 100, and a legacy score rendered on the
    // rating path would read 0.0 for every player below 100 points.
    expect(embed.description).toBe('**1.** A — 3');
  });

  it('/top stars renders battle stars', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    ctx.db.insert(schema.battleProgress).values({ userId: 'a', stageId: 's1', stars: 2 }).run();
    const i = fakeCommand({ name: 'top', user: 'a', options: { metric: 'stars', scope: 'global' } });
    await leaderboardsModule.commands[0].execute(ctx, i.asChatInput());
    const embed = (i.replies[0] as { embeds: Array<{ toJSON(): { title?: string; description?: string } }> }).embeds[0].toJSON();
    expect(embed.title).toContain('Battle Stars');
    expect(embed.description).toBe('**1.** A — 2');
  });

  it('offers exactly the eight metrics the service knows', () => {
    const json = leaderboardsModule.commands[0].data.toJSON() as {
      options?: Array<{ name: string; choices?: Array<{ value: string }> }>;
    };
    const metric = json.options!.find((o) => o.name === 'metric')!;
    expect(metric.choices!.map((c) => c.value))
      .toEqual(['rating', 'cash', 'collection', 'legacy', 'stars', 'duels', 'season', 'attendance']);
  });

  it('ranks live season points, agreeing with the /season hub', () => {
    const base = makeCtx();
    base.setNow(690 * 30 * 86_400_000);   // SEASON_EPOCH is 690
    for (const id of ['a', 'b']) getOrCreateUser(base, id, id.toUpperCase());
    rollSeason(base, 'a'); rollSeason(base, 'b');
    track(base, 'a', 'expeditions_claimed', 10);   // 50
    track(base, 'b', 'expeditions_claimed', 4);    // 20
    const rows = topPlayers(base, 'season', 'global', null);
    expect(rows.map((r) => [r.userId, r.value])).toEqual([['a', 50], ['b', 20]]);
    expect(rows[0].value).toBe(seasonPoints(base, 'a'));
  });

  // Rows are retained per season (badgeAt on a past row is a permanent record), so a
  // player who has played more than one season has more than one season_progress row.
  // seasonScores must score them off the CURRENT season's row only — an unfiltered read
  // would return the whole history and let table order pick an arbitrary baseline. The
  // stale row here is inserted AFTER the live one specifically so an unfiltered read
  // (which would iterate both and last-write-wins into the output map) lets the stale
  // headStart of 999 clobber the correct live total of 50, rather than happening to agree
  // with it by coincidence of insertion order.
  it('scores off the current season only, never a past row on the same player', () => {
    const base = makeCtx();
    base.setNow(690 * 30 * 86_400_000);   // SEASON_EPOCH is 690
    getOrCreateUser(base, 'a', 'A');
    rollSeason(base, 'a');
    track(base, 'a', 'expeditions_claimed', 10);   // 50 points this season
    // A stale row from the previous season, inserted after the live one.
    base.db.insert(schema.seasonProgress).values({
      userId: 'a', seasonIndex: 689, baselines: {}, headStart: 999, createdAt: 0,
    }).run();
    const rows = topPlayers(base, 'season', 'global', null);
    expect(rows.map((r) => [r.userId, r.value])).toEqual([['a', 50]]);
  });

  // seasonScores must compute deltas exactly the way seasonPoints (src/modules/daily/
  // season.ts's deltas()) does — over the LIVE StatId union, defaulting a missing
  // baseline key to 0 — never over whatever keys happen to be frozen into the row's
  // `baselines` JSON. The two are indistinguishable today because rollSeason freezes
  // every StatId at roll time, but this pins the board and the hub to compute the same
  // way rather than merely agreeing by coincidence of what's frozen now. Player 'a'
  // carries a nonzero head start (species seen + battle stars banked before their
  // first-ever roll); player 'b' drives one source (Park collections, cap 60) past its
  // cap, so the assertion covers the clamp path too, not only the linear one.
  it('agrees exactly with the /season hub for every player on the board', () => {
    const base = makeCtx();
    base.setNow(690 * 30 * 86_400_000);   // SEASON_EPOCH is 690
    for (const id of ['a', 'b']) getOrCreateUser(base, id, id.toUpperCase());
    base.db.insert(schema.speciesSeen).values({ userId: 'a', speciesId: 'triceratops', firstAt: 0 }).run();
    base.db.insert(schema.speciesSeen).values({ userId: 'a', speciesId: 'tyrannosaurus', firstAt: 0 }).run();
    base.db.insert(schema.battleProgress).values({ userId: 'a', stageId: 's1', stars: 3 }).run();
    base.db.insert(schema.battleProgress).values({ userId: 'a', stageId: 's2', stars: 2 }).run();
    rollSeason(base, 'a'); rollSeason(base, 'b');   // headStart frozen here, from the seed above
    track(base, 'a', 'expeditions_claimed', 3);      // 15 pts, well under its 250 cap
    track(base, 'b', 'collection_season_credits', 200);     // raw 200, clamped to the source's cap of 60
    track(base, 'b', 'dinos_fed', 9);                // 3 pts, a second uncapped source
    for (const id of ['a', 'b']) {
      expect(topPlayers(base, 'season', 'global', null).find((r) => r.userId === id)!.value)
        .toBe(seasonPoints(base, id));
    }
  });

  // Seeds a real paddock + assigned dinos (not bare dinos rows) so attendanceScores must
  // read lots to see the paddock-type filter attendanceOf/recomputeRating also apply —
  // a bare dinos-table read alone would still pass a laxer version of this test.
  const seedAttendance = (id: string, speciesIds: string[]) => {
    getOrCreateUser(ctx, id, id);
    ctx.economy.apply(id, { cash: 50_000 }, 'test:seed', 0);
    const lot = buildLot(ctx, id, 'herbivore_paddock');
    for (const speciesId of speciesIds) {
      ctx.db.insert(schema.dinos).values({
        userId: id, lotId: lot.id, speciesId, hunger: 100, lastFedAt: 0, hatchedAt: 0,
      }).run();
    }
    recomputeRating(ctx, id);
  };

  it('matches live escapes at the boundary in both scopes without settling parks or changing records', () => {
    seedAttendance('u1', ['triceratops', 'stegosaurus']);
    const members = new Map([['u1', 100]]);
    ctx.db.insert(schema.leaderboardMembers).values({ userId: 'u1', guildId: 'g1', discordJoinedAt: 100 }).run();
    ctx.db.update(schema.lots).set({ decor: ['fern'] }).where(eq(schema.lots.userId, 'u1')).run();
    ctx.db.update(schema.dinos).set({ traits: ['hardy'], habitatClock: { sinceAgeMs: 0, graceUsedMs: 3_600_000 },
      hungerHistory: [{ endAgeMs: 7_200_000, drainMs: 36_000_000 }] }).where(eq(schema.dinos.speciesId, 'triceratops')).run();
    const times = toClockDinos(ctx, 'u1').clockDinos.map(d => escapeAt(d)!).sort((a, b) => a - b);
    expect(times[0]).toBeLessThan(times[1]);
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = changes();
    const cases = [[times[0] - 1, 50], [times[0], 25], [times[1] - 1, 25], [times[1], 0], [365 * 86_400_000, 0]];
    for (const [now, expected] of cases) {
      ctx.setNow(now);
      expect(attendanceOf(ctx, 'u1').attendance).toBe(expected);
      expect(topPlayers(ctx, 'attendance', 'global', null).find(r => r.userId === 'u1')!.value).toBe(expected);
      expect(displayScores(ctx, 'attendance', 'server', 'g1', members).map(r => [r.userId, r.value])).toEqual([['u1', expected]]);
      expect(displayScores(ctx, 'attendance', 'server', 'g1', new Map([['u1', 200]]))).toEqual([]);
    }
    expect(changes()).toBe(before);
  });

  it('counts a species while one duplicate is still on display and excludes other parks’ lots', () => {
    seedAttendance('u1', ['triceratops', 'triceratops']);
    getOrCreateUser(ctx, 'a', 'A');
    const [old, fresh] = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, 'u1')).all();
    ctx.setNow(7 * 86_400_000);
    ctx.db.update(schema.dinos).set({ lastFedAt: ctx.now() }).where(eq(schema.dinos.id, fresh.id)).run();
    ctx.db.insert(schema.dinos).values({ userId: 'a', speciesId: 'stegosaurus', lotId: old.lotId,
      hunger: 100, lastFedAt: ctx.now(), hatchedAt: ctx.now() }).run();
    const board = topPlayers(ctx, 'attendance', 'global', null);
    expect(board.find(r => r.userId === 'u1')!.value).toBe(25);
    expect(board.find(r => r.userId === 'a')!.value).toBe(0);
    expect(attendanceOf(ctx, 'a').attendance).toBe(0);
  });

  it('isolates a retired species and excludes stored or already escaped residents', () => {
    seedAttendance('u1', ['triceratops']);
    const [{ lotId }] = ctx.db.select().from(schema.dinos).all();
    const base = { userId: 'u1', lastFedAt: 0, hatchedAt: 0 };
    ctx.db.insert(schema.dinos).values([
      { ...base, speciesId: 'retired', lotId },
      { ...base, speciesId: 'gallimimus', lotId, escapedAt: 0 },
      { ...base, speciesId: 'stegosaurus', lotId: null },
    ]).run();
    seedAttendance('u2', ['triceratops', 'stegosaurus']);
    expect(topPlayers(ctx, 'attendance', 'global', null).map(r => [r.userId, r.value])).toEqual([['u2', 50], ['u1', 25]]);
    expect(guestsPayload(ctx, 'u1').embeds[0].toJSON().description).toContain('**Attendance:** 25 /');
  });

  it('excludes an unknown paddock from both live displays', () => {
    seedAttendance('u1', ['triceratops']);
    ctx.db.update(schema.lots).set({ kind: 'retired' }).where(eq(schema.lots.userId, 'u1')).run();
    expect(topPlayers(ctx, 'attendance', 'global', null)[0].value).toBe(0);
    expect(guestsPayload(ctx, 'u1').embeds[0].toJSON().description).toContain('**Attendance:** 0 /');
  });

  it('ranks parks by attendance, most varied first', () => {
    seedAttendance('u1', ['triceratops']);
    seedAttendance('u2', ['triceratops', 'gallimimus', 'stegosaurus']);

    const board = topPlayers(ctx, 'attendance', 'global', null);
    // Full ordering, not just the winner: a board that merely put u2 first without
    // also placing u1 second could still be silently dropping or misordering rows.
    expect(board.map((r) => r.userId)).toEqual(['u2', 'u1']);
    expect(board[0].value).toBeGreaterThan(board[1].value);
  });

  it('returns an empty attendance board for a guild with no registered members', () => {
    expect(topPlayers(ctx, 'attendance', 'server', 'g-empty')).toEqual([]);
  });

  // The board and /guests view must never disagree on the formula — both read
  // attendanceFrom, one batched across the whole board, the other per-user.
  it('agrees with /guests view (attendanceOf) for the same player', () => {
    seedAttendance('u1', ['triceratops', 'gallimimus']);
    const board = topPlayers(ctx, 'attendance', 'global', null);
    expect(board[0].value).toBe(attendanceOf(ctx, 'u1').attendance);
    expect(board[0].value).toBeGreaterThan(0);
  });

  it('/top duels ranks by the stored Elo as a whole number', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    ctx.db.update(schema.users).set({ duelRating: 1180 }).where(eq(schema.users.discordId, 'a')).run();
    const i = fakeCommand({ name: 'top', user: 'a', options: { metric: 'duels', scope: 'global' } });
    await leaderboardsModule.commands[0].execute(ctx, i.asChatInput());
    const embed = (i.replies[0] as { embeds: Array<{ toJSON(): { title?: string; description?: string } }> }).embeds[0].toJSON();
    expect(embed.title).toContain('Duel');
    // Never '11.8': only rating is stored ×100.
    expect(embed.description).toContain('1,180');
  });
});

describe('/top visit buttons', () => {
  beforeEach(() => { ctx = makeCtx(); ctx.config.modules.park = true; });

  const board = async (n: number, withholdFirst = false) => {
    for (let k = 0; k < n; k++) {
      getOrCreateUser(ctx, `p${k}`, `P${k}`);
      if (k || !withholdFirst) ctx.db.insert(schema.parkTourShares).values({ userId: `p${k}`, guildId: 'home', grantId: shareId() }).run();
      ctx.db.update(schema.users).set({ cash: 1_000 - k, parkRating: 100 })
        .where(eq(schema.users.discordId, `p${k}`)).run();
    }
    const i = fakeCommand({ name: 'top', user: 'p0', guild: 'home', options: { metric: 'cash', scope: 'global' } });
    await leaderboardsModule.commands[0].execute(ctx, i.asChatInput());
    return i;
  };

  it('mints one Visit button per row, capped at five', async () => {
    const i = await board(8);
    const ids = JSON.stringify(i.replies[0]).match(/top:global:home:p\d+/g)!;
    // Discord allows five buttons per action row; the board shows ten.
    expect(ids).toEqual(['top:global:home:p0', 'top:global:home:p1', 'top:global:home:p2', 'top:global:home:p3', 'top:global:home:p4']);
  });

  it('mints exactly as many buttons as there are rows when fewer than five', async () => {
    const i = await board(2);
    expect(JSON.stringify(i.replies[0]).match(/top:global:home:p\d+/g)).toEqual(['top:global:home:p0', 'top:global:home:p1']);
  });

  it('keeps an unshared park’s score and labels the shared park with its original rank', async () => {
    const text = JSON.stringify((await board(2, true)).replies[0]);
    expect(text).toContain('P0');
    expect(text).toContain('Visit #2');
    expect(text).not.toContain('Visit #1');
    expect(text).not.toContain('top:global:home:p0');
  });

  it('keeps a spectator off an empty board', async () => {
    const i = fakeCommand({ name: 'top', user: 'nobody', options: { metric: 'cash', scope: 'global' } });
    await leaderboardsModule.commands[0].execute(ctx, i.asChatInput());
    expect(i.replies[0]).toMatchObject({ components: [] });
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
  });
});

describe('top:visit', () => {
  beforeEach(() => { ctx = makeCtx(); ctx.config.modules.park = true; });

  const click = async (customId: string, user = 'viewer') => {
    const i = fakeButton({ customId, user, guild: 'home' });
    await leaderboardsModule.components.find((c) => c.prefix === 'top')!.execute(ctx, i.asInteraction() as never);
    return i;
  };

  it('renders that park as a new message, leaving the board intact', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    ctx.db.update(schema.users).set({ parkRating: 300 }).where(eq(schema.users.discordId, 'a')).run();
    ctx.db.insert(schema.parkTourShares).values({ userId: 'a', guildId: 'home', grantId: shareId() }).run();
    const i = await click('top:global:home:a');
    // deferReply + editReply, never i.update: the leaderboard the button sits on must
    // survive the click.
    expect(i.deferOpts).toHaveLength(1);
    expect((i.replies[0] as { embeds?: unknown[] }).embeds).toHaveLength(1);
  });

  it('withholds an old global Visit after withdrawal, across servers, and with the park module disabled', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    ctx.db.insert(schema.parkTourShares).values({ userId: 'a', guildId: 'other', grantId: shareId() }).run();
    for (const id of ['top:global:other:a', 'top:global:home:a', 'top:global:a']) {
      expect((await click(id)).replies[0]).not.toHaveProperty('embeds');
    }
    ctx.db.insert(schema.parkTourShares).values({ userId: 'a', guildId: 'home', grantId: shareId() }).run();
    ctx.config.modules.park = false;
    expect((await click('top:global:home:a')).replies[0]).not.toHaveProperty('embeds');
  });

  it('absorbs an unknown action instead of erroring', async () => {
    const i = await click('top:whatever:a');
    expect(i.deferOpts).toHaveLength(1);
    expect(i.replies).toHaveLength(0);
  });

  it('answers ephemerally for a target with no park, never publicly', async () => {
    const i = await click('top:global:home:ghost');
    // The existence check runs ahead of the defer: deferReply commits the interaction to a
    // PUBLIC message, so answering after it broadcast the miss to the channel. Both sibling
    // surfaces (/park view user:, park:tour) answer this condition ephemerally.
    expect(i.deferOpts).toHaveLength(0);
    expect(replyText(i.replies[0])).toContain('no shared showcase');
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });

  it('creates no user row for the clicker', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    ctx.db.update(schema.users).set({ parkRating: 300 }).where(eq(schema.users.discordId, 'a')).run();
    ctx.db.insert(schema.parkTourShares).values({ userId: 'a', guildId: 'home', grantId: shareId() }).run();
    const visit = await click('top:global:home:a', 'stranger');
    expect(JSON.stringify(visit.replies)).toContain('Park grounds');
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'stranger')).get())
      .toBeUndefined();
  });
});
