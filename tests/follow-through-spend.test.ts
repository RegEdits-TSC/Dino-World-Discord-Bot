import { parkControlKey } from '../src/modules/park/control-key.js';
import { describe, it, expect, vi } from 'vitest';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { adminReset } from '../src/modules/admin/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import { makeCtx, fakeButton, fakeCommand, replyText, testRegistry } from './harness.js';
import { routeInteraction } from '../src/core/router.js';
import { schema } from '../src/core/db/index.js';
import { getOrCreateUser, openParkFromHub } from '../src/modules/park/service.js';
import { repeatDigKey, startExpedition, activeExpedition, expeditionFeeFor } from '../src/modules/expeditions/service.js';
import { EXPEDITION_SITES } from '../src/data/sites.js';
import { dailyEggOffers, eggPriceAt, todaysDeal } from '../src/modules/shop/service.js';
import { eventMods, worldEventFor } from '../src/core/world.js';
import { ALL_MODULES } from '../src/core/module-list.js';
import type { Config } from '../src/core/config.js';

const DAY = 86_400_000;

/** Every custom_id on a payload's action rows, read out of the REAL builder JSON.
 *  Builder JSON is snake_case: `custom_id`, never `customId`.
 *  `?.components ?? []` on BOTH counts: a REFUSAL reply is `{ content, flags }` with no
 *  components key at all, and an unrouted or deferred click leaves `replies[0]` undefined
 *  entirely. The helper must answer "no ids" in both cases rather than throwing, or every
 *  refusal case below dies here instead of asserting what it came to assert — and every
 *  red step that predicts an empty list would report a TypeError instead. */
type MintedRows = { components?: ReadonlyArray<{ toJSON(): unknown }> } | undefined;
function mintedIds(reply: unknown): string[] {
  const rows = (reply as MintedRows)?.components ?? [];
  return rows
    .flatMap((r) => (r.toJSON() as { components: Array<{ custom_id?: string }> }).components)
    .map((c) => c.custom_id)
    .filter((id): id is string => typeof id === 'string');
}

/** The rendered label of one minted button, for whole-string assertions. */
function labelOf(reply: unknown, customId: string): string {
  const rows = (reply as MintedRows)?.components ?? [];
  return rows
    .flatMap((r) => (r.toJSON() as { components: Array<{ custom_id?: string; label?: string }> }).components)
    .find((c) => c.custom_id === customId)!.label!;
}

const cashOf = (c: ReturnType<typeof makeCtx>, id: string): number =>
  c.db.select().from(schema.users).where(eq(schema.users.discordId, id)).get()!.cash;

/** A player who can afford several digs. users.cash defaults to 500, so this leaves 50,500. */
function seedDigger(c: ReturnType<typeof makeCtx>, id = 'u1'): void {
  getOrCreateUser(c, id, 'Reg');
  c.economy.apply(id, { cash: 50_000 }, 'seed', c.now());
}

/** Dispatch to coastal_dig and advance to its return. coastal_dig's durationMs IS 15 minutes
 *  and claimExpedition refuses only on `returnsAt > now`, so landing exactly on it counts as
 *  returned — the same idiom tests/alert-buttons.test.ts already uses. 15 minutes never
 *  crosses a UTC midnight from the day starts these tests use, so the world event cannot
 *  move underneath a fixture. */
function digAndReturn(c: ReturnType<typeof makeCtx>, id = 'u1') {
  const dig = startExpedition(c, id, 'coastal_dig', null);
  c.setNow(dig.returnsAt);
  return dig;
}

describe('Dig again — the button', () => {
  it('/expedition claim mints the Dig again button carrying the owner and the site', async () => {
    const ctx = makeCtx();
    seedDigger(ctx);
    digAndReturn(ctx);
    const i = fakeCommand({ name: 'expedition', sub: 'claim', user: 'u1' });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    // toContain, never a whole-list toEqual: Tasks G7-B and G4-D each add a second control to
    // this same array, and the ONE whole-list assertion over this surface lives in Task 29 (G8-A)'s
    // GRAPH so a deletion is a single findable failure rather than four.
    expect(mintedIds(i.replies[0])).toContain('exp:again:u1:coastal_dig');
    expect(labelOf(i.replies[0], 'exp:again:u1:coastal_dig')).toBe('🧭 Dig again');
  });

  it("the exp:claim button's own update mints it too, so both claim surfaces agree", async () => {
    const ctx = makeCtx();
    seedDigger(ctx);
    const dig = digAndReturn(ctx);
    const b = fakeButton({ customId: `exp:claim:u1:${dig.id}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(mintedIds(b.replies[0])).toContain('exp:again:u1:coastal_dig');
    expect(labelOf(b.replies[0], 'exp:again:u1:coastal_dig')).toBe('🧭 Dig again');
  });

  it('an unrecognised exp action still acknowledges rather than painting "This interaction failed"', async () => {
    // Already true today, and pinned here because Task 20 (G7-B) restructures this handler and must
    // keep it true: the unknown-action arm stays FIRST, ahead of the owner check. That ordering
    // is also pinned by tests/alert-buttons.test.ts's 'exp defers before the owner check on an
    // unknown action, even with a mismatched uid'.
    const ctx = makeCtx();
    seedDigger(ctx);
    const b = fakeButton({ customId: 'exp:whatever:u1', user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replies).toHaveLength(0);
    expect(b.deferOpts).toHaveLength(1);
    expect(b.deferOpts[0]).toMatchObject({ kind: 'update' });
    expect(activeExpedition(ctx, 'u1')).toBeUndefined();
  });
});

/**
 * makeCtx leaves `config.modules` as `{}` (tests/harness.ts:21) and Task 9 (G4-B) deliberately
 * keeps it that way, so every CROSS-MODULE mint below — expeditions and the shop both minting
 * an id the HATCHERY module handles — is gated on `ctx.config.modules.hatchery` and would
 * suppress its own button under a plain ctx. Every case that asserts such a button EXISTS
 * builds its ctx here too, not only the module-disabled ones, or it would go green having
 * watched the gate close rather than the button ship. `testRegistry` is a separate object and
 * stays fully enabled on purpose: the gate reads ctx.config, not the registry, so a fixture
 * has to move exactly that. Same shape as Task 22 (G4-D)'s fixture, declared again rather than
 * imported — no test file imports another test file's helpers.
 */
function modulesConfig(over: Record<string, boolean> = {}): Config {
  return {
    token: 't', clientId: 'c', databasePath: ':memory:', ownerId: 'owner',
    // Derived from ALL_MODULES, never a hand-written list of names: a gate added later on a
    // module this literal happened not to name would read `undefined`, suppress its own
    // control, and leave the test green with nothing to show for it. tests/harness.ts already
    // compiles this exact expression for testRegistry, so it is proven under `npm run typecheck`.
    modules: { ...Object.fromEntries(ALL_MODULES.map((m) => [m.name, true])), ...over },
  };
}
const ctxWithModules = (over: Record<string, boolean> = {}, nowMs = 0) =>
  makeCtx({ nowMs, config: modulesConfig(over) });

const eggsOf = (c: ReturnType<typeof makeCtx>, id: string) =>
  c.db.select().from(schema.eggs).where(eq(schema.eggs.userId, id)).all();

describe('the exp:claim update carries both follow-through controls', () => {
  it('leaves the replacement park and its ready expedition untouched on an old click', async () => {
    const ctx = ctxWithModules({}, 9 * DAY);
    try {
      seedDigger(ctx);
      const original = digAndReturn(ctx);
      adminReset(ctx, 'u1');
      const ready = digAndReturn(ctx);
      const stale = fakeButton({ customId: `exp:claim:u1:${original.id}`, user: 'u1' });
      const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
      const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
      const before = writes();
      await routeInteraction(ctx, testRegistry, stale.asInteraction(), hooks);
      expect(stale.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('out of date') });
      expect(hooks.preDispatch).not.toHaveBeenCalled();
      expect(hooks.postDispatch).not.toHaveBeenCalled();
      expect(writes()).toBe(before);
      expect(activeExpedition(ctx, 'u1')?.id).toBe(ready.id);
    } finally { ctx.db.$client.close(); }
  });

  it('mints Dig again AND Incubate for the egg it just found, and the Incubate id routes', async () => {
    // ctxWithModules, not a plain makeCtx: the Incubate mint is gated on
    // ctx.config.modules.hatchery and the harness default is `{}`, so a plain ctx would make
    // the gate suppress the very button this case is here to see.
    const ctx = ctxWithModules({}, 9 * DAY);
    seedDigger(ctx);
    const dig = digAndReturn(ctx);
    const claimedAt = ctx.now();

    const b = fakeButton({ customId: `exp:claim:u1:${dig.id}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    const egg = eggsOf(ctx, 'u1')[0]!;
    expect(mintedIds(b.replies[0])).toContain('exp:again:u1:coastal_dig');
    expect(mintedIds(b.replies[0])).toContain(`hatch:inc:u1:${egg.id}`);

    // Mint it, then ROUTE it. Asserting the id alone would not catch a prefix that resolves
    // to no handler: routeInteraction has no else-branch for an unresolved prefix, so a dead
    // id is a fully silent no-op.
    const inc = `hatch:inc:u1:${egg.id}`;
    const click = fakeButton({ customId: inc, user: 'u1' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    expect(click.deferOpts).toHaveLength(0);
    expect(ctx.db.select().from(schema.eggs).where(eq(schema.eggs.id, egg.id)).get()!.incubationStartedAt)
      .toBe(claimedAt);
  });

  it('mints no Incubate row when the hatchery module is disabled', async () => {
    const ctx = ctxWithModules({ hatchery: false }, 9 * DAY);
    seedDigger(ctx);
    const dig = digAndReturn(ctx);
    const b = fakeButton({ customId: `exp:claim:u1:${dig.id}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    const egg = eggsOf(ctx, 'u1')[0]!;
    expect(mintedIds(b.replies[0])).not.toContain(`hatch:inc:u1:${egg.id}`);
    // Dig again still ships: this gate is about the hatchery module, not about the reply.
    expect(mintedIds(b.replies[0])).toContain('exp:again:u1:coastal_dig');
  });
});

describe('Dig again — the confirm card', () => {
  // Day 9 is Heat Wave (expeditionFee x1) and day 10 is Amber Storm (expeditionFee x2).
  // These assertions are not decoration: they are what makes every fixture below a statement
  // about the real world-event pipeline rather than about two constants someone typed.
  // WORLD_SALT or a reorder of WORLD_EVENTS moves which day is which, and this fails loudly
  // instead of the fee tests going quietly vacuous.
  it('day 9 and day 10 really do price coastal_dig differently, through the real pipeline', () => {
    expect(worldEventFor(9 * DAY).id).toBe('heat_wave');
    expect(worldEventFor(10 * DAY).id).toBe('amber_storm');
    expect(eventMods(9 * DAY).expeditionFee).toBe(1);
    expect(eventMods(10 * DAY).expeditionFee).toBe(2);
    expect(expeditionFeeFor(EXPEDITION_SITES.coastal_dig.cost, eventMods(9 * DAY).expeditionFee)).toBe(200);
    expect(expeditionFeeFor(EXPEDITION_SITES.coastal_dig.cost, eventMods(10 * DAY).expeditionFee)).toBe(400);
  });

  it('opens an ephemeral card whose confirm button carries the fee it was minted for', async () => {
    const ctx = makeCtx({ nowMs: 9 * DAY });
    seedDigger(ctx);
    digAndReturn(ctx);
    const claim = fakeCommand({ name: 'expedition', sub: 'claim', user: 'u1' });
    await routeInteraction(ctx, testRegistry, claim.asInteraction());
    // The REAL minted id, read back out of the payload that mints it — never hand-typed.
    const openId = mintedIds(claim.replies[0]).find((id) => id.startsWith('exp:again:'))!;

    const open = fakeButton({ customId: openId, user: 'u1' });
    const before = cashOf(ctx, 'u1');
    await routeInteraction(ctx, testRegistry, open.asInteraction());

    expect(open.deferOpts).toHaveLength(0);
    expect(open.replies).toHaveLength(1);
    expect((open.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    expect(mintedIds(open.replies[0])).toContain(`exp:send:u1:coastal_dig:200:1,0:${repeatDigKey(ctx, 'u1')}`);
    expect(labelOf(open.replies[0], `exp:send:u1:coastal_dig:200:1,0:${repeatDigKey(ctx, 'u1')}`)).toBe('Dig — 200 cash');
    // Nothing is spent by OPENING the card — read before the click, compared after it.
    expect(cashOf(ctx, 'u1')).toBe(before);
    expect(activeExpedition(ctx, 'u1')).toBeUndefined();
  });

  it('quotes the DOUBLED fee, in the card text as well as the id, on an Amber Storm day', async () => {
    const ctx = makeCtx({ nowMs: 10 * DAY });
    seedDigger(ctx);
    const b = fakeButton({ customId: 'exp:again:u1:coastal_dig', user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(mintedIds(b.replies[0])).toContain(`exp:send:u1:coastal_dig:400:1,0:${repeatDigKey(ctx, 'u1')}`);
    expect(labelOf(b.replies[0], `exp:send:u1:coastal_dig:400:1,0:${repeatDigKey(ctx, 'u1')}`)).toBe('Dig — 400 cash');
    // The LAST rendered line, whole — never a substring around the number. The line above it
    // is the world-event header, whose emoji resolves through EMOJI_FALLBACK and is not what
    // this case is about.
    const lines = replyText(b.replies[0]).split('\n');
    expect(lines[lines.length - 1]).toBe('Send a crew to **Coastal Dig** for **400** cash?');
  });

  it('a bystander gets nothing back but a refusal', async () => {
    const ctx = makeCtx({ nowMs: 9 * DAY });
    seedDigger(ctx);
    seedDigger(ctx, 'u2');
    const b = fakeButton({ customId: 'exp:again:u1:coastal_dig', user: 'u2' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(replyText(b.replies[0])).toBe('That is not your expedition.');
    // A refusal is content-only, so mintedIds takes its `?? []` branch — no card, no button.
    expect(mintedIds(b.replies[0])).toHaveLength(0);
  });

  it('a forged site segment is acknowledged and dropped, never priced', async () => {
    // EXPEDITION_SITES is a PLAIN object literal (src/data/sites.ts), so
    // EXPEDITION_SITES['constructor'] reads back truthy off Object.prototype and its .cost is
    // undefined. A truthiness guard would quote "undefined for NaN cash" and mint
    // exp:send:u1:constructor:NaN.
    const ctx = makeCtx({ nowMs: 9 * DAY });
    seedDigger(ctx);
    for (const forged of ['exp:again:u1:constructor', 'exp:again:u1:__proto__', 'exp:again:u1']) {
      const b = fakeButton({ customId: forged, user: 'u1' });
      await routeInteraction(ctx, testRegistry, b.asInteraction());
      expect(b.replies, forged).toHaveLength(0);
      expect(b.deferOpts, forged).toHaveLength(1);
      expect(b.deferOpts[0], forged).toMatchObject({ kind: 'update' });
    }
  });
});

describe('Dig again — the confirm click', () => {
  /** Open the card on whatever day ctx is at and hand back the confirm id it really minted. */
  async function openCard(ctx: ReturnType<typeof makeCtx>): Promise<string> {
    const b = fakeButton({ customId: 'exp:again:u1:coastal_dig', user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    return mintedIds(b.replies[0])[0]!;
  }
  const digRows = (c: ReturnType<typeof makeCtx>) =>
    c.db.select().from(schema.txLog).all().filter((r) => r.reason === 'expedition:coastal_dig');

  it.each(['legacy', 'public', 'reset', 'deleted', 'replacement', 'claimed', 'shortfall'])(
    'rejects a %s order before player updates', async kind => {
      const ctx = makeCtx({ nowMs: 9 * DAY });
      try {
        seedDigger(ctx);
        const customId = kind === 'legacy' ? 'exp:send:u1:coastal_dig:200:1,0' : await openCard(ctx);
        const click = () => fakeButton({ customId, user: 'u1', ephemeral: kind !== 'public' });
        if (kind === 'shortfall') ctx.db.update(schema.users).set({ cash: 199 }).run();
        if (kind === 'reset') adminReset(ctx, 'u1');
        if (kind === 'deleted' || kind === 'replacement') {
          resolveDeletion(ctx, 'u1', beginDeletion(ctx, 'u1')!, true);
          if (kind === 'replacement') seedDigger(ctx);
        }
        if (kind === 'claimed') {
          const hooks = { postDispatch: vi.fn() };
          await routeInteraction(ctx, testRegistry, click().asInteraction(), hooks);
          expect(hooks.postDispatch).toHaveBeenCalledOnce();
          ctx.setNow(activeExpedition(ctx, 'u1')!.returnsAt);
          const claim = fakeCommand({ name: 'expedition', sub: 'claim', user: 'u1' });
          await routeInteraction(ctx, testRegistry, claim.asInteraction());
          expect(activeExpedition(ctx, 'u1')).toBeUndefined();
        }
        const writes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
        const before = writes();
        const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
        const b = click();
        await routeInteraction(ctx, testRegistry, b.asInteraction(), hooks);
        expect(b.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral,
          content: expect.stringMatching(/preview|Not enough cash/) });
        expect(writes()).toBe(before);
        expect(hooks.preDispatch).not.toHaveBeenCalled();
        expect(hooks.postDispatch).not.toHaveBeenCalled();
        if (kind === 'claimed') {
          const fresh = fakeButton({ customId: await openCard(ctx), user: 'u1' });
          await routeInteraction(ctx, testRegistry, fresh.asInteraction());
          expect(activeExpedition(ctx, 'u1')).toBeDefined();
        }
      } finally { ctx.db.$client.close(); }
    });

  it('draws the same quests before an Amber Ridge departure spends the last $1,000', async () => {
    const depart = async (viaButton: boolean) => {
      const ctx = makeCtx({ nowMs: 9 * DAY });
      try {
        openParkFromHub(ctx, 'u1', 'Reg', ctx.now());
        Object.assign(ctx.config.modules, { daily: true, park: true, expeditions: true, hatchery: true, shop: true });
        ctx.db.update(schema.users).set({ cash: 1000, ratingHighWater: 300 }).run();
        if (viaButton) {
          const open = fakeButton({ customId: 'exp:again:u1:amber_ridge', user: 'u1' });
          await routeInteraction(ctx, testRegistry, open.asInteraction(), dailyRouterHooks);
          expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
          const click = fakeButton({ customId: mintedIds(open.replies[0])[0], user: 'u1' });
          await routeInteraction(ctx, testRegistry, click.asInteraction(), dailyRouterHooks);
        } else {
          const start = fakeCommand({ name: 'expedition', sub: 'start', user: 'u1', options: { site: 'amber_ridge' } });
          await routeInteraction(ctx, testRegistry, start.asInteraction(), dailyRouterHooks);
        }
        expect(cashOf(ctx, 'u1')).toBe(0);
        const board = ctx.db.select().from(schema.dailyQuests).all();
        expect(board.some(q => q.questId === 'expedition_2')).toBe(true);
        return board;
      } finally { ctx.db.$client.close(); }
    };
    expect(await depart(true)).toEqual(await depart(false));
  });

  it('honors the displayed fee if the event changes while the purchase waits for its transaction', async () => {
    const ctx = makeCtx({ nowMs: 9 * DAY });
    seedDigger(ctx);
    const confirmId = await openCard(ctx);
    const before = cashOf(ctx, 'u1');
    const beforeRows = digRows(ctx).length;
    ctx.now = () => (ctx.db.$client.inTransaction ? 10 : 9) * DAY;
    const click = fakeButton({ customId: confirmId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    expect(replyText(click.replies[0])).toContain('costs 400 cash now, not 200');
    expect(cashOf(ctx, 'u1')).toBe(before);
    expect(digRows(ctx)).toHaveLength(beforeRows);
    expect(activeExpedition(ctx, 'u1')).toBeUndefined();
  });

  it('REFUSES the confirm when one UTC rollover has moved the fee under it', async () => {
    // Minted on day 9 (Heat Wave, fee x1 -> 200). Clicked on day 10 (Amber Storm, fee x2 ->
    // 400). The clock crossing one midnight is what moves the price — nothing here writes a
    // wrong number into the id, which would prove only that `!==` works.
    const ctx = makeCtx({ nowMs: 9 * DAY });
    seedDigger(ctx);
    const confirmId = await openCard(ctx);
    expect(confirmId).toBe(`exp:send:u1:coastal_dig:200:1,0:${repeatDigKey(ctx, 'u1')}`);

    ctx.setNow(10 * DAY);
    const before = cashOf(ctx, 'u1');
    const beforeRows = digRows(ctx).length;
    const click = fakeButton({ customId: confirmId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());

    expect(replyText(click.replies[0])).toBe(
      'Coastal Dig costs 400 cash now, not 200 — reopen the expedition preview for the current price.');
    expect((click.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    expect(cashOf(ctx, 'u1')).toBe(before);
    expect(digRows(ctx)).toHaveLength(beforeRows);
    expect(activeExpedition(ctx, 'u1')).toBeUndefined();
  });

  it('refreshes the preview when rewards change at the same fee', async () => {
    const ctx = makeCtx({ nowMs: 14 * DAY });
    seedDigger(ctx);
    const confirm = await openCard(ctx);
    ctx.setNow(15 * DAY);
    const before = cashOf(ctx, 'u1');
    const click = fakeButton({ customId: confirm, user: 'u1' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    expect(replyText(click.replies[0])).toContain('cash bonus or egg odds changed');
    expect(cashOf(ctx, 'u1')).toBe(before);
    expect(activeExpedition(ctx, 'u1')).toBeUndefined();
  });

  it('requires a fresh quote for old confirmation buttons', async () => {
    const ctx = makeCtx();
    seedDigger(ctx);
    for (const action of ['firstyes', 'againyes']) {
      const click = fakeButton({ customId: `exp:${action}:u1:coastal_dig:200`, user: 'u1' });
      await routeInteraction(ctx, testRegistry, click.asInteraction());
      expect(replyText(click.replies[0])).toContain('preview expired');
    }
    expect(activeExpedition(ctx, 'u1')).toBeUndefined();
  });

  it('charges exactly once on the happy path, and refuses a second click of the same confirm', async () => {
    const ctx = makeCtx({ nowMs: 9 * DAY });
    seedDigger(ctx);
    const confirmId = await openCard(ctx);
    const before = cashOf(ctx, 'u1');
    const beforeRows = digRows(ctx).length;

    const first = fakeButton({ customId: confirmId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, first.asInteraction());
    expect(first.deferOpts).toHaveLength(0);
    expect(cashOf(ctx, 'u1')).toBe(before - 200);
    expect(digRows(ctx)).toHaveLength(beforeRows + 1);
    expect(activeExpedition(ctx, 'u1')!.siteId).toBe('coastal_dig');
    // The card blanks itself. Second layer only — any OTHER open message still holds a stale
    // button, which is why the price segment above is the actual guard.
    expect(mintedIds(first.replies[0])).toHaveLength(0);

    const afterFirst = cashOf(ctx, 'u1');
    const second = fakeButton({ customId: confirmId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, second.asInteraction());
    expect(replyText(second.replies[0])).toBe('You already have an expedition out — claim it first.');
    expect(cashOf(ctx, 'u1')).toBe(afterFirst);
    expect(digRows(ctx)).toHaveLength(beforeRows + 1);
  });

  it('a bystander clicking the confirm dispatches nothing and pays nothing', async () => {
    const ctx = makeCtx({ nowMs: 9 * DAY });
    seedDigger(ctx);
    seedDigger(ctx, 'u2');
    const confirmId = await openCard(ctx);
    const before = cashOf(ctx, 'u2');
    const b = fakeButton({ customId: confirmId, user: 'u2' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(replyText(b.replies[0])).toBe('That is not your expedition.');
    expect(cashOf(ctx, 'u2')).toBe(before);
    expect(activeExpedition(ctx, 'u2')).toBeUndefined();
    expect(activeExpedition(ctx, 'u1')).toBeUndefined();
  });

  it('quotes the shortfall when the player cannot afford the dig it just confirmed', async () => {
    const ctx = makeCtx({ nowMs: 9 * DAY });
    getOrCreateUser(ctx, 'u1', 'Reg');
    // Three different numbers — needed 200, held 45, short 155 — so a swapped-argument bug
    // in shortfallLine cannot render identically. An expedition SITE is a proper place name
    // and takes no article, matching /expedition start's own wording (Task 3 (G1-C)).
    ctx.db.update(schema.users).set({ cash: 45 }).where(eq(schema.users.discordId, 'u1')).run();
    const confirmId = await openCard(ctx);
    const click = fakeButton({ customId: confirmId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    expect(replyText(click.replies[0]))
      .toBe('Not enough cash — Coastal Dig costs 200, you have 45 (155 short).');
    expect(cashOf(ctx, 'u1')).toBe(45);
    expect(activeExpedition(ctx, 'u1')).toBeUndefined();
  });

  it('a non-integer price segment is acknowledged and dropped', async () => {
    const ctx = makeCtx({ nowMs: 9 * DAY });
    seedDigger(ctx);
    for (const forged of ['exp:send:u1:coastal_dig:abc', 'exp:send:u1:coastal_dig']) {
      const b = fakeButton({ customId: forged, user: 'u1' });
      await routeInteraction(ctx, testRegistry, b.asInteraction());
      expect(b.replies, forged).toHaveLength(0);
      expect(b.deferOpts[0], forged).toMatchObject({ kind: 'update' });
    }
    expect(activeExpedition(ctx, 'u1')).toBeUndefined();
  });
});

describe('Buy another — the button', () => {
  it('/shop egg mints the Buy another button carrying the owner and the rarity', async () => {
    const ctx = makeCtx();
    openParkFromHub(ctx, 'u1', 'Reg', ctx.now());
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', ctx.now());
    // Day 0 really does offer it. `common` is structurally always in the rotation at the
    // uncommon ceiling — the pool there is exactly ['common','uncommon'] and slice(0,3)
    // cannot truncate it — so the pre-buy rotation gate cannot swallow this case.
    expect(dailyEggOffers(0, 0)).toContain('common');
    const i = fakeCommand({ name: 'shop', sub: 'egg', user: 'u1', options: { rarity: 'common' } });
    await routeInteraction(ctx, testRegistry, i.asInteraction());
    // toContain for the id this task owns; Task 26 (G4-E) adds a second control to this same
    // array and Task 29 (G8-A)'s GRAPH is the one place the whole list is pinned.
    expect(mintedIds(i.replies[0])).toContain('shop:again:u1:common');
    expect(labelOf(i.replies[0], 'shop:again:u1:common')).toBe('🥚 Buy another');
  });
});

describe('the sell prefix acknowledges an action it does not know', () => {
  it('defers rather than painting "This interaction failed"', async () => {
    // Spec §3.3, applied to the third switch this work edits: a bare return leaves the
    // interaction unanswered, and a stale id from an older deploy lands exactly here.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'Reg');
    const b = fakeButton({ customId: 'sell:whatever:1', user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replies).toHaveLength(0);
    expect(b.deferOpts[0]).toMatchObject({ kind: 'update' });
  });
});

describe('Buy another — the confirm card', () => {
  // Day 17 is Clear Skies (eggPrice x1) and day 18 is Bumper Harvest (eggPrice x1.25). The
  // daily deal is `uncommon` on both, so `common` is undiscounted either side and the ONLY
  // thing moving its price is the world event. These assertions keep every fixture below a
  // statement about the real pipeline rather than about typed constants.
  it('day 17 and day 18 really do price a common egg differently, through the real pipeline', () => {
    expect(worldEventFor(17 * DAY).id).toBe('clear_skies');
    expect(worldEventFor(18 * DAY).id).toBe('bumper_harvest');
    expect(eventMods(17 * DAY).eggPrice).toBe(1);
    expect(eventMods(18 * DAY).eggPrice).toBe(1.25);
    expect(todaysDeal(17 * DAY).rarity).toBe('uncommon');
    expect(todaysDeal(18 * DAY).rarity).toBe('uncommon');
    expect(dailyEggOffers(0, 17 * DAY)).toContain('common');
    expect(dailyEggOffers(0, 18 * DAY)).toContain('common');
    expect(eggPriceAt('common', 17 * DAY)).toBe(500);
    expect(eggPriceAt('common', 18 * DAY)).toBe(625);
  });

  it('opens an ephemeral card whose confirm button carries the price it was minted for', async () => {
    const ctx = makeCtx({ nowMs: 17 * DAY });
    openParkFromHub(ctx, 'u1', 'Reg', ctx.now());
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', ctx.now());
    const buy = fakeCommand({ name: 'shop', sub: 'egg', user: 'u1', options: { rarity: 'common' } });
    await routeInteraction(ctx, testRegistry, buy.asInteraction());
    // The REAL minted id, read back out of the payload that mints it.
    const openId = mintedIds(buy.replies[0]).find((id) => id.startsWith('shop:again:'))!;

    const open = fakeButton({ customId: openId, user: 'u1' });
    const before = cashOf(ctx, 'u1');
    await routeInteraction(ctx, testRegistry, open.asInteraction());

    expect(open.deferOpts).toHaveLength(0);
    expect((open.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    expect(mintedIds(open.replies[0])).toContain(`shop:buy:u1:common:500:${parkControlKey(ctx, 'u1')}`);
    expect(labelOf(open.replies[0], `shop:buy:u1:common:500:${parkControlKey(ctx, 'u1')}`)).toBe('Buy — 500 cash');
    // The card's own sentence, whole — never a substring around the number.
    expect(replyText(open.replies[0])).toBe('Buy another **common** egg for **500** cash?');
    // Nothing is spent by OPENING the card — read before the click, compared after it.
    expect(cashOf(ctx, 'u1')).toBe(before);
    expect(eggsOf(ctx, 'u1')).toHaveLength(1);   // the one /shop egg bought, and no more
  });

  it('quotes the Bumper Harvest price when the card is opened on day 18', async () => {
    const ctx = makeCtx({ nowMs: 18 * DAY });
    getOrCreateUser(ctx, 'u1', 'Reg');
    const b = fakeButton({ customId: 'shop:again:u1:common', user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(mintedIds(b.replies[0])).toContain(`shop:buy:u1:common:625:${parkControlKey(ctx, 'u1')}`);
    expect(labelOf(b.replies[0], `shop:buy:u1:common:625:${parkControlKey(ctx, 'u1')}`)).toBe('Buy — 625 cash');
    expect(replyText(b.replies[0])).toBe('Buy another **common** egg for **625** cash?');
  });

  it('refuses to open a card for a rarity that has left the rotation', async () => {
    // At an epic ceiling, day 0 offers rare and day 1 does not.
    const ctx = makeCtx({ nowMs: DAY });
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.db.update(schema.users).set({ ratingHighWater: 400 })
      .where(eq(schema.users.discordId, 'u1')).run();
    expect(dailyEggOffers(400, DAY)).not.toContain('rare');
    const b = fakeButton({ customId: 'shop:again:u1:rare', user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(replyText(b.replies[0])).toBe("A rare egg isn't in today's rotation — see /shop view.");
    expect(mintedIds(b.replies[0])).toHaveLength(0);
  });

  it('a bystander gets a refusal and no card', async () => {
    const ctx = makeCtx({ nowMs: 17 * DAY });
    getOrCreateUser(ctx, 'u1', 'Reg');
    getOrCreateUser(ctx, 'u2', 'Two');
    const b = fakeButton({ customId: 'shop:again:u1:common', user: 'u2' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(replyText(b.replies[0])).toBe('That is not your purchase.');
    expect(mintedIds(b.replies[0])).toHaveLength(0);
  });

  it('a forged rarity segment is acknowledged and dropped, never echoed and never priced', async () => {
    const ctx = makeCtx({ nowMs: 17 * DAY });
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', ctx.now());
    for (const forged of ['shop:again:u1:__proto__', 'shop:again:u1:constructor', 'shop:again:u1:mythic', 'shop:again:u1']) {
      const b = fakeButton({ customId: forged, user: 'u1' });
      await routeInteraction(ctx, testRegistry, b.asInteraction());
      expect(b.replies, forged).toHaveLength(0);
      expect(b.deferOpts[0], forged).toMatchObject({ kind: 'update' });
    }
    expect(eggsOf(ctx, 'u1')).toHaveLength(0);
  });

  it('an unrecognised shop action acknowledges rather than painting "This interaction failed"', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'Reg');
    const b = fakeButton({ customId: 'shop:whatever:u1', user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replies).toHaveLength(0);
    expect(b.deferOpts[0]).toMatchObject({ kind: 'update' });
  });
});

describe('Buy another — the confirm click', () => {
  async function openCard(ctx: ReturnType<typeof makeCtx>, rarity: string): Promise<string> {
    const b = fakeButton({ customId: `shop:again:u1:${rarity}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    return mintedIds(b.replies[0])[0]!;
  }

  it('REFUSES the confirm when one UTC rollover has moved the price under it', async () => {
    // Minted on day 17 (Clear Skies -> 500), clicked on day 18 (Bumper Harvest -> 625). The
    // clock crossing one midnight is what moves the price — nothing here writes a wrong number
    // into the id, which would prove only that `!==` works. `common` is on offer on BOTH days,
    // so the rotation recheck passes and this case isolates the price guard.
    const ctx = makeCtx({ nowMs: 17 * DAY });
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', ctx.now());
    const confirmId = await openCard(ctx, 'common');
    expect(confirmId).toBe(`shop:buy:u1:common:500:${parkControlKey(ctx, 'u1')}`);

    ctx.setNow(18 * DAY);
    const before = cashOf(ctx, 'u1');
    const click = fakeButton({ customId: confirmId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());

    expect(replyText(click.replies[0])).toBe(
      'A common egg costs 625 cash now, not 500 — open the Buy another card for the current price.');
    expect((click.replies[0] as { flags?: number }).flags).toBe(MessageFlags.Ephemeral);
    expect(cashOf(ctx, 'u1')).toBe(before);
    expect(eggsOf(ctx, 'u1')).toHaveLength(0);
  });

  it('REFUSES the confirm when the rarity has left the rotation, at an unchanged price', async () => {
    // At an epic ceiling, day 0 offers rare and day 1 does not — and rare costs 8,000 on BOTH
    // days, so the price guard passes and this case isolates the rotation recheck.
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', ctx.now());
    ctx.db.update(schema.users).set({ ratingHighWater: 400 })
      .where(eq(schema.users.discordId, 'u1')).run();
    expect(dailyEggOffers(400, 0)).toContain('rare');
    expect(dailyEggOffers(400, DAY)).not.toContain('rare');
    expect(eggPriceAt('rare', 0)).toBe(8000);
    expect(eggPriceAt('rare', DAY)).toBe(8000);

    const confirmId = await openCard(ctx, 'rare');
    expect(confirmId).toBe(`shop:buy:u1:rare:8000:${parkControlKey(ctx, 'u1')}`);

    ctx.setNow(DAY);
    const before = cashOf(ctx, 'u1');
    const click = fakeButton({ customId: confirmId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());

    expect(replyText(click.replies[0])).toBe("A rare egg isn't in today's rotation — see /shop view.");
    expect(cashOf(ctx, 'u1')).toBe(before);
    expect(eggsOf(ctx, 'u1')).toHaveLength(0);
  });

  it('charges exactly once, hands the egg over with an Incubate button, and blanks the confirm', async () => {
    // ctxWithModules, not a plain makeCtx: the Incubate mint below is gated on
    // ctx.config.modules.hatchery, which the harness leaves `{}`.
    const ctx = ctxWithModules({}, 17 * DAY);
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', ctx.now());
    const confirmId = await openCard(ctx, 'common');
    const before = cashOf(ctx, 'u1');

    const click = fakeButton({ customId: confirmId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());

    expect(click.deferOpts).toHaveLength(0);
    expect(cashOf(ctx, 'u1')).toBe(before - 500);
    const egg = eggsOf(ctx, 'u1')[0]!;
    expect(eggsOf(ctx, 'u1')).toHaveLength(1);
    expect(ctx.db.select().from(schema.txLog).all()
      .filter((r) => r.reason === 'shop-egg:common')).toHaveLength(1);
    // The WHOLE sentence, numbers included. `/incubate egg:<id>`, never `/incubate <id>` —
    // the option is named — and it never says "below", because the button beside it is gated
    // on the hatchery module being enabled.
    expect(replyText(click.replies[0])).toBe(
      `🥚 Bought another **common** egg (#${egg.id}) for **500** cash. Incubate it with \`/incubate egg:${egg.id}\`.`);
    // The spent confirm is gone and the Incubate control has taken its place.
    expect(mintedIds(click.replies[0])).not.toContain(confirmId);
    expect(mintedIds(click.replies[0])).toContain(`hatch:inc:u1:${egg.id}`);

    // Mint it, then ROUTE it: an unresolved prefix is a fully silent no-op, so asserting the
    // id alone would not catch a dead control.
    const inc = fakeButton({ customId: `hatch:inc:u1:${egg.id}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, inc.asInteraction());
    expect(inc.deferOpts).toHaveLength(0);
    expect(ctx.db.select().from(schema.eggs).where(eq(schema.eggs.id, egg.id)).get()!.incubationStartedAt)
      .toBe(17 * DAY);
  });

  it('mints no Incubate row on the confirm when the hatchery module is disabled', async () => {
    const ctx = ctxWithModules({ hatchery: false }, 17 * DAY);
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', ctx.now());
    const confirmId = await openCard(ctx, 'common');
    const click = fakeButton({ customId: confirmId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    const egg = eggsOf(ctx, 'u1')[0]!;
    // The purchase still lands; only the dead control is withheld.
    expect(eggsOf(ctx, 'u1')).toHaveLength(1);
    expect(mintedIds(click.replies[0])).not.toContain(`hatch:inc:u1:${egg.id}`);
  });

  it('a second click of a card the confirm already replaced is refused by the router', async () => {
    // ctxWithModules again, so the componentIds fixture below models what this ctx really
    // mints: with the harness default `{}` the confirm would leave NO Incubate row behind.
    const ctx = ctxWithModules({}, 17 * DAY);
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', ctx.now());
    const confirmId = await openCard(ctx, 'common');
    const first = fakeButton({ customId: confirmId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, first.asInteraction());
    const afterFirst = cashOf(ctx, 'u1');
    const egg = eggsOf(ctx, 'u1')[0]!;

    // componentIds models the message AFTER the confirm replaced its own controls: the
    // Incubate row is what it carries now, and the confirm id is simply gone.
    const second = fakeButton({
      customId: confirmId, user: 'u1', componentIds: [`hatch:inc:u1:${egg.id}`],
    });
    await routeInteraction(ctx, testRegistry, second.asInteraction());
    expect(second.replies).toHaveLength(0);
    expect(second.deferOpts[0]).toMatchObject({ kind: 'update' });
    expect(cashOf(ctx, 'u1')).toBe(afterFirst);
    expect(eggsOf(ctx, 'u1')).toHaveLength(1);
  });

  it('a bystander clicking the confirm buys nothing and pays nothing', async () => {
    const ctx = makeCtx({ nowMs: 17 * DAY });
    getOrCreateUser(ctx, 'u1', 'Reg');
    getOrCreateUser(ctx, 'u2', 'Two');
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', ctx.now());
    ctx.economy.apply('u2', { cash: 50_000 }, 'seed', ctx.now());
    const confirmId = await openCard(ctx, 'common');
    const before = cashOf(ctx, 'u2');
    const b = fakeButton({ customId: confirmId, user: 'u2' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(replyText(b.replies[0])).toBe('That is not your purchase.');
    expect(cashOf(ctx, 'u2')).toBe(before);
    expect(eggsOf(ctx, 'u2')).toHaveLength(0);
  });

  it('quotes the shortfall when the player cannot afford the egg it just confirmed', async () => {
    const ctx = makeCtx({ nowMs: 17 * DAY });
    getOrCreateUser(ctx, 'u1', 'Reg');
    // Three different numbers — needed 500, held 120, short 380 — so a swapped-argument bug
    // in shortfallLine cannot render identically. An egg takes the indefinite article, the
    // same clause /shop egg renders (Task 3 (G1-C)).
    ctx.db.update(schema.users).set({ cash: 120 }).where(eq(schema.users.discordId, 'u1')).run();
    const confirmId = await openCard(ctx, 'common');
    const click = fakeButton({ customId: confirmId, user: 'u1' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    expect(replyText(click.replies[0]))
      .toBe('Not enough cash — a common egg costs 500, you have 120 (380 short).');
    expect(cashOf(ctx, 'u1')).toBe(120);
    expect(eggsOf(ctx, 'u1')).toHaveLength(0);
  });

  it('a non-integer price segment is acknowledged and dropped', async () => {
    const ctx = makeCtx({ nowMs: 17 * DAY });
    getOrCreateUser(ctx, 'u1', 'Reg');
    ctx.economy.apply('u1', { cash: 50_000 }, 'seed', ctx.now());
    for (const forged of ['shop:buy:u1:common:abc', 'shop:buy:u1:common']) {
      const b = fakeButton({ customId: forged, user: 'u1' });
      await routeInteraction(ctx, testRegistry, b.asInteraction());
      expect(b.replies, forged).toHaveLength(0);
      expect(b.deferOpts[0], forged).toMatchObject({ kind: 'update' });
    }
    expect(eggsOf(ctx, 'u1')).toHaveLength(0);
  });
});
