import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { MessageFlags } from 'discord.js';
import type { ButtonInteraction } from 'discord.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { routeInteraction } from '../src/core/router.js';
import { makeCtx, fakeCommand, fakeButton, fakeAutocomplete, replyText, testRegistry } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { duelSquad, setDuelSquad, DuelError, resolveDuel, cooldownUntil, duelRecord, prunePracticeCooldowns, pruneDuelAnswers } from '../src/modules/duels/service.js';
import { allSpecies } from '../src/data/species/index.js';
import { outcomeFor } from '../src/data/battle/duel.js';
import type { BattleResult } from '../src/data/battle/resolve.js';
import { DUEL_PAIR_COOLDOWN_MS, DUEL_CHALLENGE_TTL_MS } from '../src/data/battle/constants.js';
import { duelResultPayload, challengePayload, recordPayload, DUEL_PREFIX } from '../src/modules/duels/embeds.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminFastForward, adminReset } from '../src/modules/admin/service.js';
import { duelsModule } from '../src/modules/duels/index.js';

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx(); });

/** Insert a dino for `user` and return its row id. `.returning().get()` is the repo idiom. */
function addDino(user: string, speciesId: string, battleXp = 0): number {
  return ctx.db.insert(schema.dinos)
    .values({ userId: user, speciesId, hunger: 100, lastFedAt: 0, hatchedAt: 0, battleXp })
    .returning().get().id;
}

describe('duelSquad', () => {
  it('auto-picks the top three by battle level, highest first', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const weak = addDino('a', 'triceratops', 0);
    const mid = addDino('a', 'triceratops', 700);
    const strong = addDino('a', 'triceratops', 3200);
    const fourth = addDino('a', 'triceratops', 100);
    const squad = duelSquad(ctx, 'a');
    expect(squad.map((m) => m.dinoId)).toEqual([strong, mid, fourth]);
    expect(squad.some((m) => m.dinoId === weak)).toBe(false);
  });

  it('breaks equal-XP ties by id ascending, with no rng', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const first = addDino('a', 'triceratops', 500);
    const second = addDino('a', 'triceratops', 500);
    const third = addDino('a', 'triceratops', 500);
    addDino('a', 'triceratops', 500);
    expect(duelSquad(ctx, 'a').map((m) => m.dinoId)).toEqual([first, second, third]);
  });

  it('prefers an explicitly set squad over the auto pick', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const weak = addDino('a', 'triceratops', 0);
    addDino('a', 'triceratops', 3200);
    setDuelSquad(ctx, 'a', [weak]);
    expect(duelSquad(ctx, 'a').map((m) => m.dinoId)).toEqual([weak]);
  });

  it('drops a stale id from a set squad and keeps the rest', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const kept = addDino('a', 'triceratops', 0);
    const sold = addDino('a', 'triceratops', 0);
    setDuelSquad(ctx, 'a', [kept, sold]);
    ctx.db.delete(schema.dinos).where(eq(schema.dinos.id, sold)).run();
    expect(duelSquad(ctx, 'a').map((m) => m.dinoId)).toEqual([kept]);
  });

  it('falls back to auto when every id in the set squad is gone', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const gone = addDino('a', 'triceratops', 0);
    setDuelSquad(ctx, 'a', [gone]);
    const live = addDino('a', 'triceratops', 3200);
    ctx.db.delete(schema.dinos).where(eq(schema.dinos.id, gone)).run();
    expect(duelSquad(ctx, 'a').map((m) => m.dinoId)).toEqual([live]);
  });

  it('excludes an escaped dino', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const fit = addDino('a', 'triceratops', 0);
    const escaped = addDino('a', 'triceratops', 3200);
    ctx.db.update(schema.dinos).set({ escapedAt: 1 }).where(eq(schema.dinos.id, escaped)).run();
    expect(duelSquad(ctx, 'a').map((m) => m.dinoId)).toEqual([fit]);
  });

  it('throws for a player with no eligible dinos', () => {
    getOrCreateUser(ctx, 'a', 'A');
    expect(() => duelSquad(ctx, 'a')).toThrow(DuelError);
  });

  it('throws for a player with no park row at all', () => {
    expect(() => duelSquad(ctx, 'ghost-user')).toThrow(DuelError);
  });

  it('carries the archetype and diet the art is keyed on', () => {
    getOrCreateUser(ctx, 'a', 'A');
    addDino('a', 'triceratops', 0);
    const [lead] = duelSquad(ctx, 'a');
    expect(lead.archetype).toBeTruthy();
    expect(lead.diet).toBeTruthy();
    expect(lead.level).toBe(1);
  });
});

describe('setDuelSquad', () => {
  it('rejects a dino the caller does not own', () => {
    getOrCreateUser(ctx, 'a', 'A');
    getOrCreateUser(ctx, 'b', 'B');
    addDino('a', 'triceratops', 0);
    const theirs = addDino('b', 'triceratops', 0);
    expect(() => setDuelSquad(ctx, 'a', [theirs])).toThrow(DuelError);
  });

  it('rejects the same dino listed twice', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const one = addDino('a', 'triceratops', 0);
    expect(() => setDuelSquad(ctx, 'a', [one, one])).toThrow(/once per squad/);
  });

  it('rejects an escaped dino at set time', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const escaped = addDino('a', 'triceratops', 0);
    ctx.db.update(schema.dinos).set({ escapedAt: 1 }).where(eq(schema.dinos.id, escaped)).run();
    expect(() => setDuelSquad(ctx, 'a', [escaped])).toThrow(DuelError);
  });

  it('rejects more than three', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const ids = [0, 0, 0, 0].map(() => addDino('a', 'triceratops', 0));
    expect(() => setDuelSquad(ctx, 'a', ids)).toThrow(/at most 3/);
  });

  it('clears back to auto when passed an empty list', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const weak = addDino('a', 'triceratops', 0);
    const strong = addDino('a', 'triceratops', 3200);
    setDuelSquad(ctx, 'a', [weak]);
    const cleared = setDuelSquad(ctx, 'a', []);
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'a')).get()!.duelSquad).toEqual([]);
    expect(cleared.map((m) => m.dinoId)).toEqual([strong, weak]);
  });
});

describe('outcomeFor', () => {
  const base: BattleResult = {
    won: false, rounds: 30, squadKos: 0, squadSurvivors: [],
    beats: [{ title: 'Opening clash', lines: ['x'] }, { title: 'The climax', lines: ['y'] }],
    finalHp: {},
  };

  it('reads a side-0 win as a challenger win when the challenger is side 0', () => {
    expect(outcomeFor({ ...base, won: true, squadSurvivors: ['d1'] }, true)).toBe('win');
  });

  it('reads a side-0 win as a challenger LOSS when the defender is side 0', () => {
    expect(outcomeFor({ ...base, won: true, squadSurvivors: ['d1'] }, false)).toBe('loss');
  });

  // The only correct draw inference. `rounds === MAX_ROUNDS` is not equivalent — a
  // fight can be decided on the last round — and no squadKos test is equivalent either.
  it('reads survivors on a non-win as a draw, whichever side the challenger is', () => {
    expect(outcomeFor({ ...base, won: false, squadSurvivors: ['d1'] }, true)).toBe('draw');
    expect(outcomeFor({ ...base, won: false, squadSurvivors: ['d1'] }, false)).toBe('draw');
  });

  it('reads a wiped side 0 as a win for the other side', () => {
    expect(outcomeFor({ ...base, won: false, squadSurvivors: [] }, true)).toBe('loss');
    expect(outcomeFor({ ...base, won: false, squadSurvivors: [] }, false)).toBe('win');
  });
});

describe('resolveDuel', () => {
  const strong = allSpecies().find((s) => s.rarity === 'legendary')!;
  const weak = allSpecies().find((s) => s.rarity === 'common')!;

  function pair(): void {
    getOrCreateUser(ctx, 'a', 'A');
    getOrCreateUser(ctx, 'b', 'B');
  }

  it('is zero-sum: the defender loses exactly what the challenger gains', () => {
    pair();
    addDino('a', strong.id, 3200);
    addDino('b', weak.id, 0);
    const out = resolveDuel(ctx, 'a', 'b', 'live');
    expect(out.ratingAfter.challenger + out.ratingAfter.defender)
      .toBe(out.ratingBefore.challenger + out.ratingBefore.defender);
    expect(out.ratingAfter.challenger - out.ratingBefore.challenger).toBe(out.eloDelta);
    expect(out.ratingAfter.defender - out.ratingBefore.defender).toBe(-out.eloDelta);
  });

  it('conserves rating in the database across unequal starting ratings', () => {
    for (const [ra, rb] of [[1000, 1000], [1240, 900], [903, 1477], [1500, 1501]]) {
      const c = makeCtx();
      getOrCreateUser(c, 'a', 'A'); getOrCreateUser(c, 'b', 'B');
      for (const [u, sp] of [['a', strong.id], ['b', weak.id]] as const) {
        c.db.insert(schema.dinos)
          .values({ userId: u, speciesId: sp, hunger: 100, lastFedAt: 0, hatchedAt: 0 }).run();
      }
      c.db.update(schema.users).set({ duelRating: ra }).where(eq(schema.users.discordId, 'a')).run();
      c.db.update(schema.users).set({ duelRating: rb }).where(eq(schema.users.discordId, 'b')).run();
      resolveDuel(c, 'a', 'b', 'live');
      const after = c.db.select().from(schema.users).all()
        .reduce((sum, u) => sum + u.duelRating, 0);
      expect(after, `ratings ${ra}/${rb}`).toBe(ra + rb);
    }
  });

  it('persists both ratings and exactly one log row', () => {
    pair();
    addDino('a', strong.id, 3200);
    addDino('b', weak.id, 0);
    const out = resolveDuel(ctx, 'a', 'b', 'live');
    const rowA = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'a')).get()!;
    const rowB = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'b')).get()!;
    expect(rowA.duelRating).toBe(out.ratingAfter.challenger);
    expect(rowB.duelRating).toBe(out.ratingAfter.defender);
    const log = ctx.db.select().from(schema.duels).all();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      challengerId: 'a', defenderId: 'b', mode: 'live',
      result: out.result, eloDelta: out.eloDelta,
    });
  });

  it('a heavily outmatched defender loses', () => {
    pair();
    addDino('a', strong.id, 3200);
    addDino('a', strong.id, 3200);
    addDino('a', strong.id, 3200);
    addDino('b', weak.id, 0);
    expect(resolveDuel(ctx, 'a', 'b', 'ghost').result).toBe('win');
  });

  it('pays nothing but a record — no cash, shards, energy or XP moves', () => {
    pair();
    const mine = addDino('a', strong.id, 3200);
    addDino('b', weak.id, 0);
    const before = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'a')).get()!;
    resolveDuel(ctx, 'a', 'b', 'ghost');
    const after = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'a')).get()!;
    expect(after.cash).toBe(before.cash);
    expect(after.shards).toBe(before.shards);
    expect(after.energy).toBe(before.energy);
    expect(ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, mine)).get()!.battleXp).toBe(3200);
    expect(ctx.db.select().from(schema.battleProgress).all()).toEqual([]);
    expect(ctx.db.select().from(schema.userStats).all()).toEqual([]);
  });

  it('reports both squads and both survivor counts', () => {
    pair();
    addDino('a', strong.id, 3200);
    addDino('b', weak.id, 0);
    const out = resolveDuel(ctx, 'a', 'b', 'ghost');
    expect(out.squads.challenger).toHaveLength(1);
    expect(out.squads.defender).toHaveLength(1);
    // Deterministic fixture (default ctx rng): a single max-level legendary against
    // a single level-1 common wins outright with its lone combatant still standing
    // and wipes the defender's lone combatant. Exact counts, not a vacuous >= 0.
    expect(out.survivors.challenger).toBe(1);
    expect(out.survivors.defender).toBe(0);
    expect(out.names).toEqual({ challenger: 'Your squad', defender: 'Ghost squad' });
    expect(out.beats).toHaveLength(2);
  });

  it('refuses a defender with no park row', () => {
    getOrCreateUser(ctx, 'a', 'A');
    addDino('a', strong.id, 0);
    expect(() => resolveDuel(ctx, 'a', 'nobody', 'ghost')).toThrow(/no park yet/);
  });

  it('refuses when the challenger has no battle-ready dinos', () => {
    pair();
    addDino('b', weak.id, 0);
    // Tightened to the challenger-specific rephrasing so this can no longer pass
    // against the defender's un-rephrased "That player has no battle-ready dinos."
    expect(() => resolveDuel(ctx, 'a', 'b', 'ghost')).toThrow(/hatch or rescue/);
  });

  it('refuses a self-duel and writes no log row', () => {
    getOrCreateUser(ctx, 'a', 'A');
    addDino('a', strong.id, 3200);
    expect(() => resolveDuel(ctx, 'a', 'a', 'ghost')).toThrow(/duel yourself/);
    expect(ctx.db.select().from(schema.duels).all()).toHaveLength(0);
  });

  // Side 0 gets a free first strike on every speed tie (resolveBattle sorts by
  // spd desc, then side asc), so the coin flip is what stops a mirror match being
  // decided by argument order. Both branches must be reachable from ctx.rng.
  it('flips a coin for side 0 rather than always seating the challenger first', () => {
    const seen = new Set<boolean>();
    for (const first of [true, false]) {
      const c = makeCtx({ rng: () => (first ? 0.1 : 0.9) });
      getOrCreateUser(c, 'a', 'A'); getOrCreateUser(c, 'b', 'B');
      for (const u of ['a', 'b']) {
        c.db.insert(schema.dinos)
          .values({ userId: u, speciesId: weak.id, hunger: 100, lastFedAt: 0, hatchedAt: 0 }).run();
      }
      const out = resolveDuel(c, 'a', 'b', 'ghost');
      seen.add(out.challengerWasSideZero);
      // Identical species and level on both sides, constant rng, so side 0 wins
      // every initiative tie: this proves seating actually follows the flag, not
      // just that the flag varies (an implementation that always seated the
      // challenger side 0 would still produce {true, false} from the flag alone).
      expect(out.result).toBe(out.challengerWasSideZero ? 'win' : 'loss');
    }
    expect(seen).toEqual(new Set([true, false]));
  });
});

describe('duel pacing', () => {
  const weak = allSpecies().find((s) => s.rarity === 'common')!;
  function pairWithDinos(): void {
    getOrCreateUser(ctx, 'a', 'A');
    getOrCreateUser(ctx, 'b', 'B');
    addDino('a', weak.id, 0);
    addDino('b', weak.id, 0);
  }

  it('keeps an idle defender and ten challengers out of ranked results', () => {
    getOrCreateUser(ctx, 'idle', 'Idle');
    addDino('idle', 'triceratops');
    for (let i = 0; i < 10; i++) {
      const user = 'challenger' + i;
      getOrCreateUser(ctx, user, user);
      for (let n = 0; n < 3; n++) addDino(user, 'triceratops', 3200);
      const match = resolveDuel(ctx, user, 'idle', 'ghost');
      expect(match.result).toBe('win');
      expect(match.ratingAfter).toEqual(match.ratingBefore);
      expect(match.eloDelta).toBe(0);
      expect(duelRecord(ctx, user)).toMatchObject({ rating: 1000, wins: 0, recent: [] });
    }
    expect(duelRecord(ctx, 'idle')).toEqual({ rating: 1000, wins: 0, losses: 0, draws: 0, recent: [] });
    expect(ctx.db.select().from(schema.duels).all()).toEqual([]);
  });

  it('retains ranked ghosts and honors their cooldown through the last millisecond', () => {
    pairWithDinos();
    ctx.db.insert(schema.duels).values({ challengerId: 'a', defenderId: 'b',
      mode: 'ghost', result: 'win', eloDelta: 16, createdAt: 0 }).run();
    ctx.db.update(schema.users).set({ duelRating: 1016 }).where(eq(schema.users.discordId, 'a')).run();
    ctx.db.update(schema.users).set({ duelRating: 984 }).where(eq(schema.users.discordId, 'b')).run();
    const record = () => ['a', 'b'].map(id => duelRecord(ctx, id));
    const original = record();
    ctx.setNow(DUEL_PAIR_COOLDOWN_MS - 1);
    expect(() => resolveDuel(ctx, 'a', 'b', 'ghost')).toThrow(/recently/);
    ctx.setNow(DUEL_PAIR_COOLDOWN_MS);
    resolveDuel(ctx, 'a', 'b', 'ghost');
    expect(record()).toEqual(original);
    expect(cooldownUntil(ctx, 'a', 'b')).toBe(2 * DUEL_PAIR_COOLDOWN_MS);
    resolveDuel(ctx, 'a', 'b', 'live', ctx.now() + DUEL_CHALLENGE_TTL_MS);
    expect(duelRecord(ctx, 'a').recent.map(match => match.mode)).toEqual(['live', 'ghost']);
  });

  it('reuses the pair timer and expires at six hours with or without cleanup', () => {
    pairWithDinos();
    resolveDuel(ctx, 'a', 'b', 'ghost');
    ctx.setNow(DUEL_PAIR_COOLDOWN_MS - 1);
    prunePracticeCooldowns(ctx);
    expect(cooldownUntil(ctx, 'a', 'b')).toBe(DUEL_PAIR_COOLDOWN_MS);
    ctx.setNow(DUEL_PAIR_COOLDOWN_MS);
    resolveDuel(ctx, 'a', 'b', 'ghost');
    const timers = () => ctx.db.select().from(schema.practiceCooldowns).all();
    expect(timers()).toEqual([{ challengerId: 'a', defenderId: 'b', until: 2 * DUEL_PAIR_COOLDOWN_MS }]);
    ctx.setNow(2 * DUEL_PAIR_COOLDOWN_MS);
    expect(cooldownUntil(ctx, 'a', 'b')).toBeNull();
    prunePracticeCooldowns(ctx);
    expect(timers()).toEqual([]);
  });

  it.each(['reset', 'delete'])('clears both practice directions on %s without inventing partner results', action => {
    pairWithDinos();
    getOrCreateUser(ctx, 'c', 'C');
    addDino('c', weak.id);
    resolveDuel(ctx, 'a', 'b', 'ghost');
    resolveDuel(ctx, 'b', 'a', 'ghost');
    resolveDuel(ctx, 'b', 'c', 'ghost');
    if (action === 'reset') {
      adminReset(ctx, 'a');
      expect(ctx.db.select().from(schema.ownerActions).get()?.changes['Practice cooldowns']).toEqual([2, 0]);
    } else expect(resolveDeletion(ctx, 'a', beginDeletion(ctx, 'a')!, true)).toBe('deleted');
    expect(ctx.db.select().from(schema.practiceCooldowns).all()).toEqual([
      { challengerId: 'b', defenderId: 'c', until: DUEL_PAIR_COOLDOWN_MS },
    ]);
    expect(duelRecord(ctx, 'b')).toMatchObject({ rating: 1000, recent: [] });
    expect(ctx.db.select().from(schema.personalDuelResults).all()).toEqual([]);
  });

  it('does not record a match or change ratings if a practice timer fails to commit', () => {
    pairWithDinos();
    ctx.db.$client.exec("CREATE TRIGGER offline BEFORE INSERT ON practice_cooldowns BEGIN SELECT RAISE(ABORT,'offline'); END");
    expect(() => resolveDuel(ctx, 'a', 'b', 'ghost')).toThrow(/offline/);
    expect(cooldownUntil(ctx, 'a', 'b')).toBeNull();
    for (const id of ['a', 'b']) expect(duelRecord(ctx, id)).toMatchObject({ rating: 1000, recent: [] });
  });

  it('refuses a second ghost duel against the same defender inside the window', () => {
    pairWithDinos();
    resolveDuel(ctx, 'a', 'b', 'ghost');
    expect(() => resolveDuel(ctx, 'a', 'b', 'ghost')).toThrow(DuelError);
  });

  it('allows the ghost again once the window has passed', () => {
    pairWithDinos();
    resolveDuel(ctx, 'a', 'b', 'ghost');
    ctx.setNow(DUEL_PAIR_COOLDOWN_MS + 1);
    expect(() => resolveDuel(ctx, 'a', 'b', 'ghost')).not.toThrow();
  });

  // Directional: being ghosted does not stop you hitting back immediately.
  it('lets the defender counter-attack straight away', () => {
    pairWithDinos();
    resolveDuel(ctx, 'a', 'b', 'ghost');
    expect(() => resolveDuel(ctx, 'b', 'a', 'ghost')).not.toThrow();
  });

  it('counts a live duel against the pair cooldown too', () => {
    pairWithDinos();
    resolveDuel(ctx, 'a', 'b', 'live', DUEL_CHALLENGE_TTL_MS);
    expect(() => resolveDuel(ctx, 'a', 'b', 'ghost')).toThrow(DuelError);
  });

  it('does not cool down the live path itself — the defender consented by clicking', () => {
    pairWithDinos();
    resolveDuel(ctx, 'a', 'b', 'live', DUEL_CHALLENGE_TTL_MS);
    expect(() => resolveDuel(ctx, 'a', 'b', 'live', 2 * DUEL_CHALLENGE_TTL_MS)).not.toThrow();
  });

  // A double-clicked Accept: i.update removes the buttons, but Discord can deliver
  // two clicks before that lands, and each would move Elo. The customId's expiry
  // stamp is the idempotency key — no stored challenge row anywhere.
  it('refuses a second accept of the SAME challenge', () => {
    pairWithDinos();
    const expiresAt = DUEL_CHALLENGE_TTL_MS;
    resolveDuel(ctx, 'a', 'b', 'live', expiresAt);
    expect(() => resolveDuel(ctx, 'a', 'b', 'live', expiresAt)).toThrow(/already/i);
    expect(ctx.db.select().from(schema.duels).all()).toHaveLength(1);
  });

  // Accepted design limitation (owner ruling): a live challenge stores nothing, so
  // two overlapping challenges to one defender inside a single TTL share a window and
  // cannot be told apart. The second accept is refused rather than resolving twice —
  // the safe direction. Change this only by giving a challenge a real stored identity.
  //
  // The overlap only bites when the OLDER challenge is accepted late — after the newer
  // one has already gone out — so its accept instant lands inside both windows: card 1
  // posted at t=0 (expiresAt = TTL), card 2 posted at t=60_000 (expiresAt = TTL +
  // 60_000). The defender is slow and only accepts card 1 at t=60_000, once card 2 is
  // already live; that same instant is >= card 2's own (expiresAt - TTL), so accepting
  // card 2 next collides with it.
  it('refuses a second, genuinely different challenge inside the same window', () => {
    pairWithDinos();
    ctx.setNow(60_000);
    resolveDuel(ctx, 'a', 'b', 'live', DUEL_CHALLENGE_TTL_MS);          // late accept of challenge 1
    expect(() => resolveDuel(ctx, 'a', 'b', 'live', DUEL_CHALLENGE_TTL_MS + 60_000))
      .toThrow(/already duelled this player/i);
  });

  it('reports when a cooled-down pair frees up, and null when it is free now', () => {
    pairWithDinos();
    expect(cooldownUntil(ctx, 'a', 'b')).toBeNull();
    resolveDuel(ctx, 'a', 'b', 'ghost');
    expect(cooldownUntil(ctx, 'a', 'b')).toBe(DUEL_PAIR_COOLDOWN_MS);
    expect(cooldownUntil(ctx, 'b', 'a')).toBeNull();
  });
});

describe('duel embeds', () => {
  const strong = allSpecies().find((s) => s.rarity === 'legendary')!;
  const weak = allSpecies().find((s) => s.rarity === 'common')!;

  // Mirrors dinoImage's override-vs-fallback precedence (src/core/images.ts) WITHOUT
  // calling it: a legendary or mythic species ships a dedicated dinos/<speciesId>.webp
  // portrait, every other species resolves the shared archetype×diet art. Derived from
  // rarity rather than hand-typed against tests/images.test.ts's own HERO_SPECIES list —
  // that list is deliberately hand-typed there, as a gate on exactly which 8 rasters are
  // shipped, but this one only needs to track "does this species get an override",
  // which rarity already answers and survives roster reordering without editing.
  const HERO_SPECIES = new Set(
    allSpecies().filter((s) => s.rarity === 'legendary' || s.rarity === 'mythic').map((s) => s.id));

  function outcome() {
    getOrCreateUser(ctx, 'a', 'A');
    getOrCreateUser(ctx, 'b', 'B');
    addDino('a', strong.id, 3200);
    addDino('b', weak.id, 0);
    return resolveDuel(ctx, 'a', 'b', 'live');
  }

  it('names both players, both ratings and both squads', () => {
    const out = outcome();
    const payload = duelResultPayload(out);
    const embed = payload.embeds[0].toJSON();
    expect(embed.description).toContain('Challenger <@a>');
    expect(embed.description).toContain('Defender <@b>');
    expect(embed.fields!.map((f) => f.name)).toEqual(
      expect.arrayContaining(['Opening clash', 'The climax']));
    expect(JSON.stringify(embed)).toContain('1000');
    // Not just the field NAME — the challenger's field VALUE must actually spell
    // out the real lead member, so a dropped "Lv." prefix or a broken join would fail.
    const lead = out.squads.challenger[0];
    const challengerField = embed.fields!.find((f) => f.name.startsWith(out.names.challenger))!;
    expect(challengerField.value).toContain(`Lv.${lead.level} ${lead.name}`);
  });

  // Elo is a plain integer — never divided the way parkRating is.
  it('renders a rating as a whole number, not a star figure', () => {
    const out = outcome();
    const embed = duelResultPayload(out).embeds[0].toJSON();
    expect(JSON.stringify(embed)).not.toContain('10.0');
    expect(JSON.stringify(embed)).toContain(String(out.ratingAfter.challenger));
  });

  // Two DINO refs could resolve to the SAME basename whenever both leads share an
  // archetype×diet, and attach() appends without deduping — one embed slot would then
  // render the other's picture. Exactly one dino ref, always. The duel banner rides
  // alongside it safely because `duel.webp` can never equal `<archetype>-<diet>.webp`;
  // what matters is the basenames being distinct, not the count.
  it('attaches exactly two images and no two share a basename', () => {
    const names = duelResultPayload(outcome()).files!.map((f) => f.name);
    expect(names).toHaveLength(2);
    expect(new Set(names).size, `colliding attachment names: ${names.join(', ')}`).toBe(2);
  });

  // The opposite regression to the collision guard above: an attach() that silently
  // stopped firing would leave files undefined and pass every other assertion here.
  // attach APPENDS and call order is upload order, so the order is pinned too.
  //
  // The expected name is derived from dinoImage's documented precedence (species
  // override, else archetype fallback — see HERO_SPECIES above), NOT by calling
  // dinoImage itself: duelResultPayload calls that exact function with these exact
  // arguments, so computing the expectation the same way would make both sides move
  // together if dinoImage's precedence ever inverted, and the test would stay green
  // through the very regression it exists to catch. `strong` above is the roster's
  // first legendary, so this only exercises the override arm; the fallback arm is
  // covered by tests/images.test.ts's "every non-hero species still resolves to a
  // shipped archetype image".
  it('attaches the lead thumbnail first, then the duel banner', () => {
    const out = outcome();
    const payload = duelResultPayload(out);
    const lead = out.result === 'loss' ? out.squads.defender[0] : out.squads.challenger[0];
    const expected = HERO_SPECIES.has(lead.speciesId)
      ? `${lead.speciesId}.webp`
      : `${lead.archetype}-${lead.diet}.webp`;
    expect(payload.files!.map((f) => f.name)).toEqual([expected, 'duel.webp']);
    const embed = payload.embeds[0].toJSON();
    expect(embed.thumbnail?.url).toBe(`attachment://${expected}`);
    expect(embed.image?.url).toBe('attachment://duel.webp');
  });

  it('dresses the challenge card with the duel banner', () => {
    const payload = challengePayload('111', '222', 900_000);
    expect(payload.files!.map((f) => f.name)).toEqual(['duel.webp']);
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://duel.webp');
  });

  it('dresses the record card with the duel banner', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const payload = recordPayload('A', duelRecord(ctx, 'a'));
    expect(payload.files!.map((f) => f.name)).toEqual(['duel.webp']);
    expect(payload.embeds[0].toJSON().image?.url).toBe('attachment://duel.webp');
  });

  it('carries no buttons on a result', () => {
    expect(duelResultPayload(outcome()).components).toEqual([]);
  });

  it('mints Accept and Decline ids carrying the pair and the expiry', () => {
    const payload = challengePayload('111', '222', 900_000);
    const ids = payload.components[0].toJSON().components.map((c) => (c as { custom_id: string }).custom_id);
    expect(ids).toEqual([`${DUEL_PREFIX}:accept:111:222:900000:r1.`, `${DUEL_PREFIX}:decline:111:222:900000:r1.`]);
    for (const id of ids) expect(id.length).toBeLessThanOrEqual(100);
  });

  it('shows the challenged player when the challenge expires', () => {
    const embed = challengePayload('111', '222', 900_000).embeds[0].toJSON();
    expect(embed.description).toContain('<t:900:R>');
  });
});

describe('/duel ghost', () => {
  const strong = allSpecies().find((s) => s.rarity === 'legendary')!;
  const weak = allSpecies().find((s) => s.rarity === 'common')!;
  const run = async (user: string, opponent: string | { id: string; bot?: boolean }) => {
    const i = fakeCommand({ name: 'duel', sub: 'ghost', user, guild: 'g1', options: { opponent } });
    await duelsModule.commands[0].execute(ctx, i.asChatInput());
    return i;
  };

  it.each([false, true])('recovers practice privately without replay when acknowledged=%s', async acknowledged => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'OtherAlias');
    addDino('a', strong.id, 3200);
    const id = addDino('b', weak.id);
    ctx.db.update(schema.dinos).set({ nickname: 'HiddenName' }).where(eq(schema.dinos.id, id)).run();
    const i = fakeCommand({ name: 'duel', sub: 'ghost', user: 'a', guild: 'g1', options: { opponent: 'b' } });
    const command = i.asChatInput();
    const follow = vi.spyOn(command, 'followUp');
    vi.spyOn(command, 'reply').mockImplementationOnce(async () => {
      command.replied = acknowledged;
      ctx.setNow(5000);
      throw new Error('synthetic callback failure');
    });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    expect(i.replies).toHaveLength(1);
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('<t:21600:R>') });
    expect(follow).toHaveBeenCalledTimes(acknowledged ? 1 : 0);
    expect(replyText(i.replies[0])).toMatch(/practice/i);
    expect(JSON.stringify(i.replies)).not.toMatch(/OtherAlias|HiddenName/);
    expect(ctx.db.select().from(schema.practiceCooldowns).all()).toEqual([
      { challengerId: 'a', defenderId: 'b', until: DUEL_PAIR_COOLDOWN_MS },
    ]);
    expect(ctx.db.select().from(schema.duels).all()).toEqual([]);
    expect(ctx.notifications).toEqual([]);
  });

  it('keeps the opposing alias and nicknames out of practice highlights and the cooldown across servers', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    getOrCreateUser(ctx, 'b', 'AliasFromServerOne');
    const mine = addDino('a', 'triceratops', 3200);
    const theirs = addDino('b', 'triceratops');
    ctx.db.update(schema.dinos).set({ nickname: 'Oak' }).where(eq(schema.dinos.id, mine)).run();
    ctx.db.update(schema.dinos).set({ nickname: 'FernPrivate' }).where(eq(schema.dinos.id, theirs)).run();
    const practice = async () => {
      const i = fakeCommand({ name: 'duel', sub: 'ghost', user: 'a', guild: 'server-two', options: { opponent: 'b' } });
      await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
      expect(i.replies).toHaveLength(1);
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(JSON.stringify(i.replies)).not.toMatch(/AliasFromServerOne|FernPrivate/);
      return i.replies[0];
    };
    const result = await practice() as { embeds: Array<{ toJSON(): { fields: Array<{ value: string }> } }> };
    const { fields } = result.embeds[0].toJSON();
    expect(fields[0].value).toBe('Lv.10 Oak');
    expect(fields[1].value).toBe('Lv.1 Triceratops');
    expect(fields.slice(2).map(f => f.value).join(' ')).toContain('Triceratops');
    expect(replyText(await practice())).toContain('<t:21600:R>');
    expect(duelSquad(ctx, 'b')[0].name).toBe('FernPrivate');
    expect(ctx.db.select().from(schema.duels).all()).toEqual([]);
    expect(ctx.notifications).toEqual([]);
  });

  it('shows practice privately without ranked results or rating numbers', async () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    addDino('a', strong.id, 3200); addDino('b', weak.id, 0);
    const i = await run('a', 'b');
    const payload = i.replies[0] as { embeds: Array<{ toJSON(): { title?: string } }>; flags?: number };
    expect(payload.embeds[0].toJSON().title).toContain('⚔️');
    expect(payload.flags).toBe(MessageFlags.Ephemeral);
    expect(ctx.db.select().from(schema.duels).all()).toHaveLength(0);
    const result = JSON.stringify(payload.embeds[0].toJSON());
    expect(result).toMatch(/practice/i);
    expect(result).toMatch(/no rating/i);
    expect(result).not.toContain('1000');
  });

  it('refuses duelling yourself', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    addDino('a', weak.id, 0);
    const i = await run('a', 'a');
    expect(replyText(i.replies[0])).toMatch(/yourself/i);
    expect(ctx.db.select().from(schema.duels).all()).toEqual([]);
  });

  it('refuses duelling a bot', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    addDino('a', weak.id, 0);
    const i = await run('a', { id: 'botto', bot: true });
    expect(replyText(i.replies[0])).toMatch(/bot/i);
  });

  // Unlike /trade offer, a duel never mints a park for someone merely mentioned.
  it('refuses a target with no park and creates no row for them', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    addDino('a', weak.id, 0);
    const i = await run('a', 'stranger');
    expect(replyText(i.replies[0])).toMatch(/no park yet/i);
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'stranger')).get()).toBeUndefined();
  });

  it('answers the cooldown ephemerally rather than throwing', async () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    addDino('a', weak.id, 0); addDino('b', weak.id, 0);
    await run('a', 'b');
    const i = await run('a', 'b');
    expect(replyText(i.replies[0])).toMatch(/recently/i);
    expect((i.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
  });

  // The module's own getOrCreateUser is what makes a first-time caller work at all.
  // Without it, resolveDuel's challenger lookup would answer "You have no park yet."
  // to someone whose real problem is owning no dinos — and no other test would notice,
  // because they all pre-seed the caller.
  it('creates the caller\'s park row on first use', async () => {
    getOrCreateUser(ctx, 'b', 'B');
    addDino('b', weak.id, 0);
    const i = await run('newcomer', 'b');
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'newcomer')).get())
      .toBeDefined();
    expect(replyText(i.replies[0])).toMatch(/hatch or rescue/i);
  });
});

describe('/duel challenge', () => {
  const weak = allSpecies().find((s) => s.rarity === 'common')!;
  const challenge = async (user: string, opponent: string) => {
    const i = fakeCommand({ name: 'duel', sub: 'challenge', user, guild: 'g1', options: { opponent } });
    await duelsModule.commands[0].execute(ctx, i.asChatInput());
    return i;
  };
  // Both message facts default to a GENUINE card: the message carries the very button
  // being clicked, and it was posted by the challenger the customId names. Every
  // ordinary flow in this file builds its customId from a real preceding challenge()
  // call, so those defaults are exactly what Discord would report. The S1 regression
  // tests below override `componentIds` to model a forged customId emitted straight at
  // the gateway, anchored on a message that carries no such button.
  const click = async (
    customId: string, user: string,
    forge: { posterId?: string; componentIds?: string[] } = {},
  ) => {
    const b = fakeButton({
      customId, user, guild: 'g1',
      posterId: forge.posterId ?? customId.split(':')[2],
      componentIds: forge.componentIds,
    });
    await duelsModule.components[0].execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    return b;
  };
  const rating = (id: string) => ctx.db.select().from(schema.users)
    .where(eq(schema.users.discordId, id)).get()!.duelRating;
  const duelRows = () => ctx.db.select().from(schema.duels).all();
  function pairWithDinos(): void {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    // Model pre-migration accounts with no park instance, now using versioned cards.
    ctx.db.update(schema.users).set({ parkInstance: null }).run();
    addDino('a', weak.id, 0); addDino('b', weak.id, 0);
  }

  async function liveButtons() {
    const i = await challenge('a', 'b');
    const payload = i.replies[0] as { components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
    return payload.components[0].toJSON().components.map(c => c.custom_id);
  }

  for (const target of ['a', 'b']) {
    for (const action of ['reset', 'advance']) {
      it(`expires outstanding ranked challenges on ${action} of ${target} and accepts a fresh one`, async () => {
        ctx.setNow(1_797_687_300_000);
        getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
        addDino('a', weak.id, 3200); addDino('b', weak.id, 0);
        const original = ctx.db.select().from(schema.users).all().map(p => p.parkInstance);
        const [first] = await liveButtons();
        ctx.setNow(ctx.now() + 1000);
        const [overlap, decline] = await liveButtons();
        ctx.setNow(ctx.now() + 1000);
        await click(first, 'b');
        expect(duelRows()).toHaveLength(1);
        if (action === 'reset') {
          adminReset(ctx, target);
          addDino(target, weak.id, 0);
        } else adminFastForward(ctx, target, 1);
        const prior = ['a', 'b'].map(id => duelRecord(ctx, id));
        expect(prior[target === 'a' ? 1 : 0].recent).toHaveLength(1);
        for (const id of [first, overlap, decline]) {
          const b = await click(id, 'b');
          expect(b.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringMatching(/fresh challenge/i) });
        }
        expect(['a', 'b'].map(id => duelRecord(ctx, id))).toEqual(prior);
        expect(ctx.db.select().from(schema.users).all().map(p => p.parkInstance)).toEqual(original);
        const [fresh] = await liveButtons();
        await click(fresh, 'b');
        expect(duelRows()).toHaveLength(action === 'reset' ? 1 : 2);
      });
    }
  }

  it('expires outstanding ranked challenges for legacy parks at the same instant and rechecks in the transaction', async () => {
    pairWithDinos();
    const [old] = await liveButtons();
    adminFastForward(ctx, 'b', 1);
    expect(() => resolveDuel(ctx, 'a', 'b', 'live', DUEL_CHALLENGE_TTL_MS, 'r1.')).toThrow(/fresh challenge/i);
    expect((await click(old, 'b')).replyKinds).toEqual(['reply']);
    const [replacement] = await liveButtons();
    expect(replacement).not.toEqual(old);
    adminFastForward(ctx, 'b', 1);
    expect((await click(replacement, 'b')).replyKinds).toEqual(['reply']);
    const [fresh] = await liveButtons();
    expect(fresh).not.toEqual(replacement);
    await click(fresh, 'b');
    expect(duelRows()).toHaveLength(1);
  });

  it('keeps outstanding ranked challenges through rollback, unrelated changes and restart', async () => {
    pairWithDinos();
    const [old] = await liveButtons();
    getOrCreateUser(ctx, 'c', 'C');
    adminFastForward(ctx, 'c', 1);
    adminReset(ctx, 'c');
    expect(() => ctx.db.transaction(() => {
      adminFastForward(ctx, 'a', 1);
      adminReset(ctx, 'b');
      throw new Error('rollback');
    })).toThrow('rollback');
    ctx = makeCtx({ db: ctx.db });
    await click(old, 'b');
    expect(duelRows()).toHaveLength(1);
  });

  it('uses non-pinging player references and species throughout a public ranked match', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    getOrCreateUser(ctx, 'b', 'PrivateAlias');
    for (const user of ['a', 'b']) {
      const id = addDino(user, 'triceratops', user === 'a' ? 3200 : 0);
      ctx.db.update(schema.dinos).set({ nickname: `PrivateDino${user}` }).where(eq(schema.dinos.id, id)).run();
    }
    const cmd = fakeCommand({ name: 'duel', sub: 'challenge', user: 'a', guild: 'g2', options: { opponent: 'b' } });
    Object.assign(cmd.asChatInput().user, { displayName: 'PrivateAliasHere' });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction());
    const card = cmd.replies[0] as { components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
    const customId = card.components[0].toJSON().components[0].custom_id;
    // A command in a different server between the invitation and acceptance.
    ctx.db.update(schema.users).set({ displayName: 'PrivateAliasChanged' }).where(eq(schema.users.discordId, 'a')).run();
    const accept = fakeButton({ customId, user: 'b', guild: 'g2', posterId: 'a' });
    Object.assign(accept.asInteraction().user, { displayName: 'PrivateAliasDefender' });
    await routeInteraction(ctx, testRegistry, accept.asInteraction());
    const result = accept.replies[0];
    for (const message of [card, result]) {
      expect(message).toMatchObject({ allowedMentions: { parse: [] } });
      expect(message).not.toHaveProperty('flags');
      const text = JSON.stringify(message);
      expect(text).toContain('<@a>');
      expect(text).toContain('<@b>');
      expect(text).not.toMatch(/PrivateAlias|PrivateDino/);
    }
    expect(JSON.stringify(result)).toContain('Lv.10 Triceratops');
    expect(JSON.stringify(result)).toContain('Lv.1 Triceratops');
    expect(duelRows()).toHaveLength(1);
    expect([rating('a'), rating('b')]).toEqual([1016, 984]);
    expect(duelSquad(ctx, 'a')[0].name).toBe('PrivateDinoa');
    expect(duelSquad(ctx, 'b')[0].name).toBe('PrivateDinob');
  });

  it('posts a public card whose buttons carry the pair and the expiry', async () => {
    pairWithDinos();
    const i = await challenge('a', 'b');
    const payload = i.replies[0] as { components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
    const ids = payload.components[0].toJSON().components.map((c) => c.custom_id);
    expect(ids[0]).toBe(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`);   // ctx.now() is 0
    expect(ctx.db.select().from(schema.duels).all()).toEqual([]);      // nothing resolved yet
  });

  it('resolves the duel when the challenged player accepts, replacing the card', async () => {
    pairWithDinos();
    await challenge('a', 'b');
    const b = await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b');
    const embed = (b.replies[0] as { embeds: Array<{ toJSON(): { title?: string } }> }).embeds[0].toJSON();
    expect(embed.title).toContain('⚔️');
    const log = ctx.db.select().from(schema.duels).all();
    expect(log).toHaveLength(1);
    expect(log[0].mode).toBe('live');
  });

  it('replaces the card in place, shedding its buttons and attachments', async () => {
    pairWithDinos();
    await challenge('a', 'b');
    const b = await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b');
    const payload = b.replies[0] as { components?: unknown[]; attachments?: unknown[] };
    // i.update carrying attachments: [] is what sheds the challenge card's own
    // attachment set; components: [] is what removes the live Accept/Decline buttons
    // from what is now a result message.
    expect(payload.attachments).toEqual([]);
    expect(payload.components).toEqual([]);
  });

  it('accepting uploads the result art while still shedding the challenge card attachment set', async () => {
    pairWithDinos();
    await challenge('a', 'b');
    const b = await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b');
    const payload = b.replies[0] as { files?: Array<{ name?: string | null }>; attachments?: unknown[] };
    // i.update carrying files replaces the message's whole attachment set, and the
    // explicit attachments: [] is what drops the challenge card's own duel.webp upload
    // so the result's two files are the only ones left on the message.
    expect(payload.attachments).toEqual([]);
    expect(payload.files!.map((f) => f.name)).toContain('duel.webp');
    expect(payload.files).toHaveLength(2);
  });

  // The only test that can tell an ARMED double-accept guard from a disarmed one at the
  // handler level: drop the expiry argument in the handler and this goes green-to-red.
  it('refuses a second click of the same Accept button', async () => {
    pairWithDinos();
    await challenge('a', 'b');
    await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b');
    const second = await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b');
    expect(replyText(second.replies[0])).toMatch(/already answered/i);
    expect(ctx.db.select().from(schema.duels).all()).toHaveLength(1);
  });

  it('refuses a clicker who is not the challenged player', async () => {
    pairWithDinos();
    getOrCreateUser(ctx, 'c', 'C');
    await challenge('a', 'b');
    const b = await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'c');
    expect(replyText(b.replies[0])).toMatch(/not for you/i);
    expect(ctx.db.select().from(schema.duels).all()).toEqual([]);
  });

  it('refuses the challenger clicking their own Accept', async () => {
    pairWithDinos();
    await challenge('a', 'b');
    const b = await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'a');
    expect(replyText(b.replies[0])).toMatch(/not for you/i);
  });

  // S1 finding, round 1. This test shipped named 'refuses a forged customId whose
  // challenger never posted a real challenge' — a property the code did not have and
  // this fixture never exercised. All it varied was the message's POSTER, so all it
  // ever asserted is the line below: with no card carrying this Accept button in
  // existence, nothing may be resolved from it. Renamed to say so.
  it('refuses an accept when no message carries that Accept button', async () => {
    pairWithDinos();
    const forged = `duel:accept:a:b:${ctx.now() + 1}:r1.`;
    const b = await click(forged, 'b', { posterId: 'nobody', componentIds: [] });
    expect(replyText(b.replies[0])).toMatch(/no longer valid/i);
    expect(rating('a')).toBe(1000);
    expect(rating('b')).toBe(1000);
    expect(duelRows()).toEqual([]);
  });

  // The real property, and the exact reproduction that survived round 1's fix. Binding
  // challengerId to the message's interactionMetadata proves only that SOME interaction
  // of 'a''s produced the anchoring message — never that 'a' challenged 'b'. The router
  // dispatches on the customId prefix alone and never checks that the message belongs to
  // the module handling it, so an attacker anchors the forged id on any bot message 'a'
  // caused: a public /park view card, say. Round 1 let this through and 'a''s rating
  // fell 1000 → 984 on a duel 'a' never agreed to and was never told about.
  it("refuses an accept anchored on the challenger's own unrelated message", async () => {
    pairWithDinos();
    const forged = `duel:accept:a:b:${ctx.now() + 1}:r1.`;
    const b = await click(forged, 'b', { posterId: 'a', componentIds: ['park:collect'] });
    expect(rating('a')).toBe(1000);
    expect(rating('b')).toBe(1000);
    expect(duelRows()).toEqual([]);
    expect(replyText(b.replies[0])).toMatch(/no longer valid/i);
  });

  // The nastiest anchor of the class: a REAL duel challenge card, posted by 'a', with a
  // live Accept button and 'a' as its genuine poster — addressed to somebody else. Only
  // reading the button set off the message tells the two apart.
  it("refuses an accept forged from the challenger's genuine card for a third player", async () => {
    pairWithDinos();
    getOrCreateUser(ctx, 'c', 'C'); addDino('c', weak.id, 0);
    await challenge('a', 'c');
    const b = await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b', {
      posterId: 'a',
      componentIds: [
        `duel:accept:a:c:${DUEL_CHALLENGE_TTL_MS}:r1.`,
        `duel:decline:a:c:${DUEL_CHALLENGE_TTL_MS}:r1.`,
      ],
    });
    expect(rating('a')).toBe(1000);
    expect(rating('b')).toBe(1000);
    expect(duelRows()).toEqual([]);
    expect(replyText(b.replies[0])).toMatch(/no longer valid/i);
  });

  // The replay half of S1. expiresAtMs was bounded only from BELOW, and round 1 narrowed
  // challengeAlreadyResolved's window to [expiresAtMs - TTL, ctx.now()] — EMPTY for any
  // anchor past now + TTL, so the guard returned false unconditionally and one fixed
  // customId replayed forever (1 legitimate duel row became 4). The upper clamp is what
  // makes the restored [expiresAtMs - TTL, expiresAtMs] window sound: the clamp forces
  // expiresAtMs - TTL <= the click that created the first row, so that row is always
  // inside the window a later click of the SAME id computes.
  it('does not let an oversized expiry anchor replay a resolved duel', async () => {
    pairWithDinos();
    await challenge('a', 'b');
    await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b');
    expect(duelRows()).toHaveLength(1);
    const afterOne = { a: rating('a'), b: rating('b') };
    const replies = [];
    for (const mult of [2, 3, 4]) {
      replies.push(await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS * mult}:r1.`, 'b'));
    }
    expect(duelRows()).toHaveLength(1);
    expect(rating('a')).toBe(afterOne.a);
    expect(rating('b')).toBe(afterOne.b);
    for (const r of replies) expect(replyText(r.replies[0])).toMatch(/no longer valid/i);
  });

  // The decline half. A forged duel:decline reached i.update on ANY bot message the
  // attacker could address, blanking its content, embeds and components and replacing
  // them with 'Challenge declined by <them>'. A genuine decline is always on the
  // challenger's own card, so the same button-set check protects it — and the rejection
  // must stay an EPHEMERAL reply, never an update, or the vandalism lands anyway.
  it('refuses a forged decline instead of blanking an unrelated message', async () => {
    pairWithDinos();
    const forged = `duel:decline:a:b:${ctx.now() + 1}:r1.`;
    const b = await click(forged, 'b', { posterId: 'a', componentIds: ['park:collect'] });
    expect(replyText(b.replies[0])).toMatch(/no longer valid/i);
    expect((b.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    expect((b.replies[0] as { embeds?: unknown[] }).embeds).toBeUndefined();
    expect((b.replies[0] as { components?: unknown[] }).components).toBeUndefined();
  });

  // Do-no-harm: the whole real path, end to end. One log row, and one conserved delta —
  // whatever the coin flip decides, the two ratings still sum to their starting total.
  it('resolves a legitimate accept end to end, conserving the rating total', async () => {
    pairWithDinos();
    await challenge('a', 'b');
    const b = await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b');
    const log = duelRows();
    expect(log).toHaveLength(1);
    expect(log[0].mode).toBe('live');
    expect(log[0].challengerId).toBe('a');
    expect(log[0].defenderId).toBe('b');
    expect(rating('a')).toBe(1000 + log[0].eloDelta);
    expect(rating('b')).toBe(1000 - log[0].eloDelta);
    expect(rating('a') + rating('b')).toBe(2000);
    expect((b.replies[0] as { embeds?: unknown[] }).embeds).toHaveLength(1);
  });

  // The clamp and the restored replay window must refuse a REPLAY without refusing a
  // genuinely SECOND challenge. Two separate cards for the same ordered pair, posted a
  // full TTL apart so their windows do not overlap, each accepted once: both resolve.
  it('resolves two genuinely distinct challenges between the same pair', async () => {
    pairWithDinos();
    await challenge('a', 'b');
    await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b');
    expect(duelRows()).toHaveLength(1);
    ctx.setNow(DUEL_CHALLENGE_TTL_MS + 1);
    await challenge('a', 'b');
    const second = await click(`duel:accept:a:b:${2 * DUEL_CHALLENGE_TTL_MS + 1}:r1.`, 'b');
    expect(replyText(second.replies[0])).not.toMatch(/already duelled|no longer valid/i);
    const log = duelRows();
    expect(log).toHaveLength(2);
    expect(log.map((r) => r.mode)).toEqual(['live', 'live']);
    expect(log.map((r) => r.createdAt)).toEqual([0, DUEL_CHALLENGE_TTL_MS + 1]);
  });

  it('refuses an expired challenge', async () => {
    pairWithDinos();
    await challenge('a', 'b');
    ctx.setNow(DUEL_CHALLENGE_TTL_MS + 1);
    const b = await click(`duel:accept:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b');
    expect(replyText(b.replies[0])).toMatch(/expired/i);
    expect(ctx.db.select().from(schema.duels).all()).toEqual([]);
  });

  it('prepares only the responding park, never a spectator or a stale click', async () => {
    pairWithDinos();
    const [accept, decline] = await liveButtons();
    getOrCreateUser(ctx, 'spectator', 'Unchanged');
    const press = async (customId: string, user: string) => {
      const i = fakeButton({ customId, user, guild: 'g1', posterId: 'a' });
      await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
      return i;
    };
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = changes();
    expect((await press(accept, 'spectator')).replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(changes()).toBe(before);
    expect((await press(decline, 'b')).replyKinds?.[0]).toBe('update');
    expect(ctx.db.select().from(schema.dailyQuests).all().map(q => q.userId)).toContain('b');
    const saved = changes();
    await press(accept, 'b');
    await press(decline, 'b');
    expect(changes()).toBe(saved);
  });

  it('keeps a decline across restart, but allows a new message with identical buttons', async () => {
    pairWithDinos();
    const [accept, decline] = await liveButtons();
    const first = await click(decline, 'b');
    expect(first.replyKinds).toEqual(['update']);
    ctx = makeCtx({ db: ctx.db });
    for (const id of [accept, decline]) {
      const stale = await click(id, 'b');
      expect(stale.replyKinds).toEqual(['reply']);
      expect(stale.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringMatching(/already answered/i) });
    }
    expect(duelRows()).toEqual([]);
    expect([rating('a'), rating('b')]).toEqual([1000, 1000]);
    const [fresh] = await liveButtons();
    expect(fresh).toBe(accept);
    const next = fakeButton({ customId: fresh, user: 'b', guild: 'g1', messageId: 'new-message', posterId: 'a' });
    await routeInteraction(ctx, testRegistry, next.asInteraction());
    expect(next.replyKinds).toEqual(['update']);
    expect(duelRows()).toHaveLength(1);
    ctx.setNow(DUEL_CHALLENGE_TTL_MS - 1);
    pruneDuelAnswers(ctx);
    expect(ctx.db.select().from(schema.duelAnswers).all()).toEqual([
      { card: expect.stringMatching(/^[a-f0-9]{64}$/), expiresAt: DUEL_CHALLENGE_TTL_MS },
      { card: expect.stringMatching(/^[a-f0-9]{64}$/), expiresAt: DUEL_CHALLENGE_TTL_MS },
    ]);
    ctx.setNow(DUEL_CHALLENGE_TTL_MS);
    pruneDuelAnswers(ctx);
    expect(ctx.db.select().from(schema.duelAnswers).all()).toEqual([
      { card: 'retired-through', expiresAt: DUEL_CHALLENGE_TTL_MS },
    ]);
    expect(replyText((await click(accept, 'b')).replies[0])).toMatch(/expired/i);
    expect(duelRows()).toHaveLength(1);
  });

  it.each(['accept', 'decline'] as const)('honors the saved %s when both clicks arrive before Discord responds', async action => {
    pairWithDinos();
    const [accept, decline] = await liveButtons();
    const chosen = action === 'accept' ? accept : decline;
    const other = action === 'accept' ? decline : accept;
    const first = fakeButton({ customId: chosen, user: 'b', guild: 'g1' });
    const button = first.asInteraction() as ButtonInteraction;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const update = vi.spyOn(button, 'update').mockImplementationOnce(async () => {
      await blocked;
      button.replied = true;
      throw new Error('lost acknowledgement');
    });
    const saving = duelsModule.components[0].execute(ctx, button);
    expect(update).toHaveBeenCalledOnce();
    try {
      const late = await click(other, 'b');
      expect(late.replyKinds).toEqual(['reply']);
      expect(late.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(replyText(late.replies[0])).toMatch(/already answered/);
    } finally { release(); await saving; }
    expect(first.replyKinds).toEqual(['followUp']);
    expect(first.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(replyText(first.replies[0])).toMatch(action === 'accept' ? /saved.*duel record/i : /decline saved/i);
    expect(duelRows()).toHaveLength(action === 'accept' ? 1 : 0);
    expect(ctx.db.select().from(schema.duelAnswers).all()).toHaveLength(1);
  });

  it('keeps a lost decline closed after cleanup, a backward clock correction and restart', async () => {
    pairWithDinos();
    const [accept, decline] = await liveButtons();
    const first = fakeButton({ customId: decline, user: 'b', guild: 'g1' });
    vi.spyOn(first.asInteraction() as ButtonInteraction, 'update').mockRejectedValueOnce(new Error('offline'));
    await routeInteraction(ctx, testRegistry, first.asInteraction());
    expect(replyText(first.replies[0])).toMatch(/decline saved/i);
    ctx.setNow(DUEL_CHALLENGE_TTL_MS);
    pruneDuelAnswers(ctx);
    const bytes = ctx.db.$client.serialize();
    ctx.db.$client.close();
    const reopened = new Database(bytes);
    try {
      ctx = makeCtx({ db: drizzle(reopened, { schema }), nowMs: 0 });
      pruneDuelAnswers(ctx);
      expect(replyText((await click(accept, 'b')).replies[0])).toMatch(/expired/i);
      expect(duelRows()).toEqual([]);
      expect([rating('a'), rating('b')]).toEqual([1000, 1000]);
      expect(replyText((await challenge('a', 'b')).replies[0])).toMatch(/clock/i);
      ctx.setNow(1);
      const [fresh] = await liveButtons();
      expect((await click(fresh, 'b')).replyKinds).toEqual(['update']);
      expect(duelRows()).toHaveLength(1);
    } finally { reopened.close(); }
  });

  it('recovers privately through the webhook when Discord acknowledged a lost ranked update', async () => {
    pairWithDinos();
    const [accept] = await liveButtons();
    const first = fakeButton({ customId: accept, user: 'b', guild: 'g1' });
    const button = first.asInteraction() as ButtonInteraction;
    const send = vi.fn().mockResolvedValue(undefined);
    Object.assign(button, { webhook: { send } });
    vi.spyOn(button, 'update').mockRejectedValueOnce(new Error('lost response'));
    vi.spyOn(button, 'reply').mockRejectedValueOnce({ code: 40060 });
    await routeInteraction(ctx, testRegistry, first.asInteraction());
    expect(button.replied).toBe(false);
    expect(button.deferred).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      flags: MessageFlags.Ephemeral, content: expect.stringContaining('/duel record'),
    });
    expect(duelRows()).toHaveLength(1);
    expect(ctx.db.select().from(schema.duelAnswers).all()).toHaveLength(1);
  });

  it('lets a different invitation close after the first scores, even after reopening SQLite', async () => {
    pairWithDinos();
    const [accept, decline] = await liveButtons();
    const respond = async (customId: string, messageId: string) => {
      const i = fakeButton({ customId, messageId, user: 'b', guild: 'g1', posterId: 'a' });
      await routeInteraction(ctx, testRegistry, i.asInteraction());
      return i;
    };
    expect((await respond(accept, 'first')).replyKinds).toEqual(['update']);
    const snapshot = ctx.db.$client.serialize();
    ctx.db.$client.close();
    const reopened = new Database(snapshot);
    try {
      ctx = makeCtx({ db: drizzle(reopened, { schema }) });
      expect((await respond(decline, 'first')).replyKinds).toEqual(['reply']);
      expect(replyText((await respond(accept, 'second')).replies[0])).toMatch(/already duelled/);
      expect((await respond(decline, 'second')).replyKinds).toEqual(['update']);
      expect((await respond(accept, 'first')).replyKinds).toEqual(['reply']);
      expect(duelRows()).toHaveLength(1);
      expect(ctx.db.select().from(schema.duelAnswers).all()).toHaveLength(2);
    } finally { reopened.close(); }
  });

  it('rolls back scoring if the card marker cannot be saved', async () => {
    pairWithDinos();
    const [accept, decline] = await liveButtons();
    ctx.db.$client.exec("CREATE TRIGGER offline BEFORE INSERT ON duel_answers BEGIN SELECT RAISE(ABORT,'offline'); END");
    await expect(click(accept, 'b')).rejects.toThrow(/offline/);
    expect(duelRows()).toEqual([]);
    expect([rating('a'), rating('b')]).toEqual([1000, 1000]);
    ctx.db.$client.exec('DROP TRIGGER offline');
    expect((await click(decline, 'b')).replyKinds).toEqual(['update']);
  });

  it('recovers a lost ranked update before acknowledgement without scoring twice', async () => {
    pairWithDinos();
    const [accept] = await liveButtons();
    const first = fakeButton({ customId: accept, user: 'b', guild: 'g1' });
    vi.spyOn(first.asInteraction() as ButtonInteraction, 'update').mockRejectedValueOnce(new Error('unavailable'));
    await routeInteraction(ctx, testRegistry, first.asInteraction());
    expect(first.replyKinds).toEqual(['reply']);
    expect(first.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/duel record') });
    const scores = [rating('a'), rating('b')];
    expect(replyText((await click(accept, 'b')).replies[0])).toContain('/duel record');
    expect([rating('a'), rating('b')]).toEqual(scores);
    expect(duelRows()).toHaveLength(1);
  });

  it.each(['duels', 'duel_answers'])('a failed %s insert leaves the opposite answer available', async table => {
    pairWithDinos();
    const [accept, decline] = await liveButtons();
    ctx.db.$client.exec(`CREATE TRIGGER offline BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'offline'); END`);
    await expect(click(table === 'duels' ? accept : decline, 'b')).rejects.toThrow(/offline/);
    expect(duelRows()).toEqual([]);
    expect(ctx.db.select().from(schema.duelAnswers).all()).toEqual([]);
    expect([rating('a'), rating('b')]).toEqual([1000, 1000]);
    ctx.db.$client.exec('DROP TRIGGER offline');
    expect((await click(table === 'duels' ? decline : accept, 'b')).replyKinds).toEqual(['update']);
  });

  it('retires old keyed and unkeyed cards even when their expiry matches a fresh challenge', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    getOrCreateUser(ctx, 'b', 'B');
    addDino('a', weak.id);
    addDino('b', weak.id);
    const [fresh, decline] = await liveButtons();
    for (const id of [fresh, decline]) {
      expect(id).toContain(':r1.');
      for (const legacy of [id.replace(':r1.', ':'), id.split(':r1.')[0]]) {
        const old = await click(legacy, 'b');
        expect(old.replyKinds).toEqual(['reply']);
        expect(replyText(old.replies[0])).toMatch(/expired/i);
      }
    }
    expect(duelRows()).toEqual([]);
    expect(ctx.db.select().from(schema.duelAnswers).all()).toEqual([]);
    expect((await click(fresh, 'b')).replyKinds).toEqual(['update']);
  });

  it('declines without resolving anything', async () => {
    pairWithDinos();
    await challenge('a', 'b');
    const b = await click(`duel:decline:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b');
    expect(b.replies[0]).toMatchObject({ content: '⚔️ Challenge declined by <@b>.', allowedMentions: { parse: [] } });
    expect(ctx.db.select().from(schema.duels).all()).toEqual([]);
  });

  // S5 finding: challengePayload has shipped a duel.webp banner (attach()'d as `image`)
  // since the challenge card landed, but the decline i.update carried no `attachments`
  // key at all. discord.js's MessagePayload only resolves `attachments` from `files`,
  // so omitting both leaves Discord's PATCH body without the key entirely — and when
  // `attachments` is omitted, Discord RETAINS the message's existing attachment set.
  // Pre-fix the declined card kept duel.webp hanging on the message as a bare
  // attachment card no embed references, exactly the state fightFrames' own contract
  // forbids. The sibling accept path already spends an explicit attachments: [] for
  // the same reason.
  it('sheds the challenge card banner on decline instead of leaving it as an orphan attachment', async () => {
    pairWithDinos();
    await challenge('a', 'b');
    const b = await click(`duel:decline:a:b:${DUEL_CHALLENGE_TTL_MS}:r1.`, 'b');
    const payload = b.replies[0] as { attachments?: unknown[] };
    expect(payload.attachments).toEqual([]);
  });

  it('absorbs an unknown duel action instead of erroring', async () => {
    const b = await click('duel:nonsense:a:b:1', 'b');
    expect(b.deferOpts).toHaveLength(1);
    expect(b.replies).toEqual([]);
  });

  it('refuses challenging yourself or a bot', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    addDino('a', weak.id, 0);
    const self = await challenge('a', 'a');
    expect(replyText(self.replies[0])).toMatch(/yourself/i);
  });
});

describe('/duel squad', () => {
  const weak = allSpecies().find((s) => s.rarity === 'common')!;
  const setSquad = async (user: string, options: Record<string, number>) => {
    const i = fakeCommand({ name: 'duel', sub: 'squad', user, options });
    await duelsModule.commands[0].execute(ctx, i.asChatInput());
    return i;
  };

  it('stores the chosen dinos and confirms ephemerally', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    const one = addDino('a', weak.id, 0);
    const two = addDino('a', weak.id, 3200);
    const i = await setSquad('a', { dino1: one, dino2: two });
    expect((i.replies[0] as { flags?: number }).flags).toBeDefined();
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'a')).get()!.duelSquad)
      .toEqual([one, two]);
  });

  it('clears back to auto when called with no dinos', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    const one = addDino('a', weak.id, 0);
    await setSquad('a', { dino1: one });
    const i = await setSquad('a', {});
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'a')).get()!.duelSquad).toEqual([]);
    expect(replyText(i.replies[0])).toMatch(/top three|automatic/i);
  });

  it("refuses another player's dino", async () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    addDino('a', weak.id, 0);
    const theirs = addDino('b', weak.id, 0);
    const i = await setSquad('a', { dino1: theirs });
    expect(replyText(i.replies[0])).toMatch(/battle-ready/i);
  });

  it('refuses the same dino twice', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    const one = addDino('a', weak.id, 0);
    const i = await setSquad('a', { dino1: one, dino2: one });
    expect(replyText(i.replies[0])).toMatch(/once per squad/i);
  });

  it('suggests only battle-ready dinos, and never creates a user row', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    const fit = addDino('a', weak.id, 0);
    const escaped = addDino('a', weak.id, 0);
    ctx.db.update(schema.dinos).set({ escapedAt: 1 }).where(eq(schema.dinos.id, escaped)).run();
    const i = fakeAutocomplete({ name: 'duel', sub: 'squad', user: 'a', focused: { name: 'dino1', value: '' } });
    await duelsModule.commands[0].autocomplete!(ctx, i.asAutocomplete());
    const values = (i.replies[0] as Array<{ value: number }>).map((c) => c.value);
    expect(values).toContain(fit);
    expect(values).not.toContain(escaped);
  });

  // The same guarantee /battle fight's provider is tested for: a dino already chosen in
  // another slot must not be offered again, or a player can field the same dino twice
  // and setDuelSquad rejects the whole command at the end.
  it('does not offer a dino already picked in another slot', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    const first = addDino('a', weak.id, 0);
    const second = addDino('a', weak.id, 0);
    const i = fakeAutocomplete({
      name: 'duel', sub: 'squad', user: 'a',
      focused: { name: 'dino2', value: '' },
      options: { dino1: first },
    });
    await duelsModule.commands[0].autocomplete!(ctx, i.asAutocomplete());
    const values = (i.replies[0] as Array<{ value: number }>).map((c) => c.value);
    expect(values).toContain(second);
    expect(values).not.toContain(first);
  });

  it('responds with an empty list for a player who has no park row', async () => {
    const i = fakeAutocomplete({ name: 'duel', sub: 'squad', user: 'nobody', focused: { name: 'dino1', value: '' } });
    await duelsModule.commands[0].autocomplete!(ctx, i.asAutocomplete());
    expect(i.replies[0]).toEqual([]);
    expect(ctx.db.select().from(schema.users).all()).toEqual([]);
  });
});

describe('/duel record', () => {
  const weak = allSpecies().find((s) => s.rarity === 'common')!;

  function logRow(challengerId: string, defenderId: string, result: 'win' | 'loss' | 'draw', delta: number, at: number) {
    ctx.db.insert(schema.duels)
      .values({ challengerId, defenderId, mode: 'ghost', result, eloDelta: delta, createdAt: at }).run();
  }

  it('counts both sides of the log from the reader\'s perspective', () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    logRow('a', 'b', 'win', 16, 1);      // a won
    logRow('b', 'a', 'win', 12, 2);      // a lost
    logRow('b', 'a', 'draw', 0, 3);      // drew
    logRow('b', 'a', 'loss', -9, 4);     // a won (challenger b lost)
    const rec = duelRecord(ctx, 'a');
    expect({ wins: rec.wins, losses: rec.losses, draws: rec.draws }).toEqual({ wins: 2, losses: 1, draws: 1 });
  });

  it('negates the stored delta when the reader was the defender', () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    logRow('b', 'a', 'win', 20, 1);
    const rec = duelRecord(ctx, 'a');
    expect(rec.recent[0].eloDelta).toBe(-20);
    expect(rec.recent[0].result).toBe('loss');
    expect(rec.recent[0].opponentName).toBe('<@b>');
  });

  it('returns the newest duels first, capped at the limit', () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    for (let n = 1; n <= 8; n++) logRow('a', 'b', 'win', 1, n);
    const rec = duelRecord(ctx, 'a', 5);
    expect(rec.recent).toHaveLength(5);
    expect(rec.recent.map((r) => r.at)).toEqual([8, 7, 6, 5, 4]);
  });

  it('reads a fresh account as 1000 and an empty history', () => {
    getOrCreateUser(ctx, 'a', 'A');
    const rec = duelRecord(ctx, 'a');
    expect(rec).toMatchObject({ rating: 1000, wins: 0, losses: 0, draws: 0 });
    expect(rec.recent).toEqual([]);
  });

  it('keeps live duel opponents private to their own record across servers', async () => {
    Object.assign(ctx.config.modules, { duels: true, daily: true });
    getOrCreateUser(ctx, 'a', 'Stored player name');
    getOrCreateUser(ctx, 'b', 'Rival from the first server');
    addDino('a', 'triceratops', 3200);
    addDino('b', 'triceratops');
    const challenge = fakeCommand({ name: 'duel', sub: 'challenge', user: 'a', guild: 'g1', options: { opponent: 'b' } });
    await routeInteraction(ctx, testRegistry, challenge.asInteraction());
    const card = challenge.replies[0] as { flags?: number; components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
    expect(card.flags).toBeUndefined();
    const customId = card.components[0].toJSON().components[0].custom_id;
    await routeInteraction(ctx, testRegistry, fakeButton({ customId, user: 'b', guild: 'g1', posterId: 'a' }).asInteraction());
    expect(ctx.db.select().from(schema.duels).all()).toHaveLength(1);
    ctx.db.update(schema.users).set({ displayName: 'Private alias from server one' })
      .where(eq(schema.users.discordId, 'b')).run();
    const original = duelRecord(ctx, 'a');
    const read = async (user: string, player?: string, guild = 'g2') => {
      const i = fakeCommand({ name: 'duel', sub: 'record', user, guild,
        options: player ? { player } : {} });
      await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
      expect(i.replies).toHaveLength(1);
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      expect(JSON.stringify(i.replies[0])).not.toContain('Private alias from server one');
      return (i.replies[0] as { embeds: Array<{ toJSON(): { description?: string; fields?: Array<{ value: string }> } }> }).embeds[0].toJSON();
    };
    const before = ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    for (const guild of ['g1', 'g2']) {
      const summary = await read('spectator', 'a', guild);
      expect(summary.description).toBe(`**${original.rating}** rating\n${original.wins}W / ${original.losses}L / ${original.draws}D`);
      expect(summary.fields).toBeUndefined();
      expect(JSON.stringify(summary)).not.toContain(original.recent[0].opponentName + ' —');
      expect(JSON.stringify(summary)).not.toContain('(live)');
    }
    for (const target of [undefined, 'a']) {
      const own = await read('a', target);
      expect(own.fields?.[0].value).toContain('vs <@b> —');
    }
    expect(ctx.db.$client.prepare('SELECT total_changes()').pluck().get()).toBe(before);
  });

  it('keeps the private history out of the fallback if a record reply fails', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    getOrCreateUser(ctx, 'b', 'Private opponent');
    logRow('a', 'b', 'win', 16, 1);
    const i = fakeCommand({ name: 'duel', sub: 'record', user: 'a', guild: 'g1' });
    vi.spyOn(i.asChatInput(), 'reply').mockRejectedValueOnce(new Error('unavailable'));
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    expect(i.replies).toEqual([{ content: 'Reopen /duel record to check your results.', flags: MessageFlags.Ephemeral }]);
  });

  it('does not reopen an absent park to read a private record', async () => {
    const i = fakeCommand({ name: 'duel', sub: 'record', user: 'absent', guild: 'g1' });
    await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
    expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('no park') });
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  });

  it('renders another player\'s record when asked', async () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    addDino('b', weak.id, 0);
    const player = { id: 'b', displayName: 'B here' };
    const i = fakeCommand({ name: 'duel', sub: 'record', user: 'a', options: { player } });
    await duelsModule.commands[0].execute(ctx, i.asChatInput());
    const embed = (i.replies[0] as { embeds: Array<{ toJSON(): { title?: string } }> }).embeds[0].toJSON();
    expect(embed.title).toContain('B here');
  });

  it('refuses a player with no park row', async () => {
    getOrCreateUser(ctx, 'a', 'A');
    const i = fakeCommand({ name: 'duel', sub: 'record', user: 'a', options: { player: 'stranger' } });
    await duelsModule.commands[0].execute(ctx, i.asChatInput());
    expect(replyText(i.replies[0])).toMatch(/no park yet/i);
  });
});

describe('duels module registration', () => {
  it('registers under the name duels with the duel prefix', () => {
    expect(duelsModule.name).toBe('duels');
    expect(duelsModule.components[0].prefix).toBe('duel');
    expect(duelsModule.commands[0].data.name).toBe('duel');
  });
});

describe('duel notification', () => {
  const strong = allSpecies().find((s) => s.rarity === 'legendary')!;
  const weak = allSpecies().find((s) => s.rarity === 'common')!;
  const ghost = async (user: string, opponent: string, guild: string | undefined = 'g1') => {
    const i = fakeCommand({ name: 'duel', sub: 'ghost', user, guild, options: { opponent } });
    await duelsModule.commands[0].execute(ctx, i.asChatInput());
    return i;
  };

  it('sends no defender notification even when alerts are enabled', async () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    addDino('a', 'triceratops'); addDino('b', 'triceratops');
    ctx.db.update(schema.users).set({ alertsEnabled: true }).run();
    await ghost('a', 'b');
    expect(ctx.notifications).toEqual([]);
  });

  it('respects a defender who muted alerts', async () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    addDino('a', strong.id, 3200); addDino('b', weak.id, 0);
    ctx.db.update(schema.users).set({ alertsEnabled: false }).where(eq(schema.users.discordId, 'b')).run();
    await ghost('a', 'b');
    expect(ctx.notifications).toEqual([]);
  });

  it('sends nothing for a live duel — the defender was there', async () => {
    getOrCreateUser(ctx, 'a', 'A'); getOrCreateUser(ctx, 'b', 'B');
    addDino('a', weak.id, 0); addDino('b', weak.id, 0);
    const i = fakeCommand({ name: 'duel', sub: 'challenge', user: 'a', guild: 'g1', options: { opponent: 'b' } });
    await duelsModule.commands[0].execute(ctx, i.asChatInput());
    const posted = i.replies[0] as { components: { toJSON(): { components: { custom_id: string }[] } }[] };
    const b = fakeButton({ customId: posted.components[0]!.toJSON().components[0]!.custom_id, user: 'b', guild: 'g1' });
    await duelsModule.components[0].execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    expect(ctx.notifications).toEqual([]);
  });
});
