import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { makeCtx, fakeCommand, fakeAutocomplete, fakeButton, replyText } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { geneLabModule } from '../src/modules/genelab/index.js';
import { getOrCreateUser, buildLot } from '../src/modules/park/service.js';
import { BREED_FEE, BREED_MS, SPLICE_SHARD_COST } from '../src/data/breeding.js';
import { claimPayload, confirmPayload, statusPayload } from '../src/modules/genelab/embeds.js';

const breedCmd = geneLabModule.commands.find((c) => c.data.name === 'breed')!;
const breedBtn = geneLabModule.components.find((c) => c.prefix === 'breed')!;
const spliceCmd = geneLabModule.commands.find((c) => c.data.name === 'splice')!;
const spliceBtn = geneLabModule.components.find((c) => c.prefix === 'splice')!;

function previewClick(i: ReturnType<typeof fakeCommand>, user = 'u1', messageId = 'preview') {
  const card = i.replies[0] as { components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
  return fakeButton({ user, messageId, ephemeral: true, customId: card.components[0].toJSON().components[0].custom_id });
}

async function pairingClick(ctx: ReturnType<typeof makeCtx>, a: number, b: number, user = 'u1') {
  const i = fakeCommand({ name: 'breed', sub: 'start', user: 'u1', options: { 'parent-a': a, 'parent-b': b } });
  await breedCmd.execute(ctx, i.asChatInput());
  return previewClick(i, user, `pair-${a}-${b}`);
}

function lab(ctx: ReturnType<typeof makeCtx>) {
  getOrCreateUser(ctx, 'u1', 'u1');
  ctx.economy.apply('u1', { cash: 500_000 }, 'test', 0);
  buildLot(ctx, 'u1', 'gene_lab');
  buildLot(ctx, 'u1', 'herbivore_paddock');
  return ctx.db.select().from(schema.lots).all().find((l) => l.kind === 'herbivore_paddock')!;
}

function pair(ctx: ReturnType<typeof makeCtx>, lotId: number) {
  const a = ctx.db.insert(schema.dinos).values({
    userId: 'u1', speciesId: 'triceratops', lotId, lastFedAt: 0, hatchedAt: 0,
  }).returning().get();
  const b = ctx.db.insert(schema.dinos).values({
    userId: 'u1', speciesId: 'gallimimus', lotId, lastFedAt: 0, hatchedAt: 0,
  }).returning().get();
  return { a, b };
}

describe('/breed autocomplete', () => {
  it('responds empty for an unknown player and creates no user row', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const i = fakeAutocomplete({
      name: 'breed', sub: 'start', user: 'ghost',
      focused: { name: 'parent-a', value: '' },
    });
    await breedCmd.autocomplete!(ctx, i.asAutocomplete());
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
    expect(i.replies[0]).toEqual([]);
  });

  it('excludes a dino already locked in a breeding', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const lot = lab(ctx);
    const { a, b } = pair(ctx, lot.id);
    ctx.db.insert(schema.breedings).values({
      userId: 'u1', parentA: a.id, parentB: b.id, rarity: 'common', startedAt: 0, readyAt: 999,
    }).run();

    const i = fakeAutocomplete({
      name: 'breed', sub: 'start', user: 'u1',
      focused: { name: 'parent-a', value: '' },
    });
    await breedCmd.autocomplete!(ctx, i.asAutocomplete());
    const values = (i.replies[0] as Array<{ value: number }>).map((c) => c.value);
    expect(values).not.toContain(a.id);
  });

  it('excludes an escaped dino and a mythic dino outright, not just as invalid', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const lot = lab(ctx);
    const ok = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', lotId: lot.id, lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    const escaped = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', lotId: lot.id, lastFedAt: 0, hatchedAt: 0, escapedAt: 0,
    }).returning().get();
    const mythic = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'indominus', lotId: lot.id, lastFedAt: 0, hatchedAt: 0,
    }).returning().get();

    const i = fakeAutocomplete({
      name: 'breed', sub: 'start', user: 'u1',
      focused: { name: 'parent-a', value: '' },
    });
    await breedCmd.autocomplete!(ctx, i.asAutocomplete());
    const values = (i.replies[0] as Array<{ value: number }>).map((c) => c.value);
    expect(values).toContain(ok.id);
    expect(values).not.toContain(escaped.id);
    expect(values).not.toContain(mythic.id);
  });

  it('never puts a custom emoji tag in a label', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const lot = lab(ctx);
    pair(ctx, lot.id);
    const i = fakeAutocomplete({
      name: 'breed', sub: 'start', user: 'u1',
      focused: { name: 'parent-a', value: '' },
    });
    await breedCmd.autocomplete!(ctx, i.asAutocomplete());
    for (const c of i.replies[0] as Array<{ name: string }>) {
      expect(c.name).not.toMatch(/<:\w+:\d+>/);
    }
  });

  // The pair-relative branch (index.ts:50-53, :73-77) reads the OTHER option via
  // i.options.get() and greys out a rarity/diet mismatch as visible-but-invalid, rather
  // than hard-filtering it. None of the tests above pass `options`, so otherId/otherSpecies
  // were always 0/null and this whole branch ran untested — the focusedName ternary could
  // invert, or any of the three state labels could be wrong, with the suite still green.
  it('marks a candidate that does not match the other, already-picked parent as invalid and sorts it after valid ones', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const lot = lab(ctx);
    // triceratops: common/herbivore. Already picked as parent-b.
    const partner = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', lotId: lot.id, lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    // gallimimus: common/herbivore — matches the partner, stays valid.
    const valid = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'gallimimus', lotId: lot.id, lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    // compsognathus: common/carnivore — diet mismatch against the herbivore partner.
    const mismatched = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'compsognathus', lotId: lot.id, lastFedAt: 0, hatchedAt: 0,
    }).returning().get();

    const i = fakeAutocomplete({
      name: 'breed', sub: 'start', user: 'u1',
      focused: { name: 'parent-a', value: '' },
      options: { 'parent-b': partner.id },
    });
    await breedCmd.autocomplete!(ctx, i.asAutocomplete());
    const choices = i.replies[0] as Array<{ value: number; name: string }>;

    const mismatchedChoice = choices.find((c) => c.value === mismatched.id)!;
    expect(mismatchedChoice.name).toMatch(/does not match the other parent/);
    // Still present (visible-but-invalid), not hard-filtered like a lock/escape/mythic.
    const validIndex = choices.findIndex((c) => c.value === valid.id);
    const mismatchedIndex = choices.findIndex((c) => c.value === mismatched.id);
    expect(validIndex).toBeGreaterThanOrEqual(0);
    expect(validIndex).toBeLessThan(mismatchedIndex);
  });
});

describe('/breed start', () => {
  it('previews without charging, then the confirm button commits', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const lot = lab(ctx);
    const { a, b } = pair(ctx, lot.id);
    const before = ctx.db.select().from(schema.users).all()[0].cash;

    const i = fakeCommand({
      name: 'breed', sub: 'start', user: 'u1',
      options: { 'parent-a': a.id, 'parent-b': b.id },
    });
    await breedCmd.execute(ctx, i.asChatInput());
    // Preview only — nothing charged, nothing scheduled.
    expect(ctx.db.select().from(schema.users).all()[0].cash).toBe(before);
    expect(ctx.db.select().from(schema.breedings).all()).toHaveLength(0);

    const btn = previewClick(i);
    await breedBtn.execute(ctx, btn.asChatInput() as never);
    expect(ctx.db.select().from(schema.users).all()[0].cash).toBe(before - BREED_FEE.common);
    expect(ctx.db.select().from(schema.breedings).all()).toHaveLength(1);
  });

  it('refuses without a Gene Lab', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    ctx.economy.apply('u1', { cash: 100_000 }, 'test', 0);
    buildLot(ctx, 'u1', 'herbivore_paddock');
    const lot = ctx.db.select().from(schema.lots).all()[0];
    const { a, b } = pair(ctx, lot.id);

    const i = fakeCommand({
      name: 'breed', sub: 'start', user: 'u1',
      options: { 'parent-a': a.id, 'parent-b': b.id },
    });
    await breedCmd.execute(ctx, i.asChatInput());
    expect(replyText(i.replies[0])).toMatch(/Gene Lab/);
  });

  it('rejects a confirm for dinos the clicker does not own', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const lot = lab(ctx);
    const { a, b } = pair(ctx, lot.id);
    getOrCreateUser(ctx, 'u2', 'u2');

    const btn = await pairingClick(ctx, a.id, b.id, 'u2');
    await breedBtn.execute(ctx, btn.asChatInput() as never);
    expect(replyText(btn.replies[0])).toMatch(/do not own/);
    expect(ctx.db.select().from(schema.breedings).all()).toHaveLength(0);
  });
});

describe('/breed status and claim', () => {
  it('reports an active pairing, then hands over the egg', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const lot = lab(ctx);
    const { a, b } = pair(ctx, lot.id);
    const btn = await pairingClick(ctx, a.id, b.id);
    await breedBtn.execute(ctx, btn.asChatInput() as never);

    const status = fakeCommand({ name: 'breed', sub: 'status', user: 'u1' });
    await breedCmd.execute(ctx, status.asChatInput());
    expect(JSON.stringify(status.replies[0])).toMatch(/Gene Lab|breeding/i);

    ctx.setNow(BREED_MS.common);
    const claim = fakeCommand({ name: 'breed', sub: 'claim', user: 'u1' });
    await breedCmd.execute(ctx, claim.asChatInput());
    expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(1);
  });

  it('says so when there is nothing to claim', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    lab(ctx);
    const i = fakeCommand({ name: 'breed', sub: 'claim', user: 'u1' });
    await breedCmd.execute(ctx, i.asChatInput());
    expect(replyText(i.replies[0])).toMatch(/nothing|no breeding/i);
  });

  it('claims the oldest ready pairing first and reports how many remain', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const lot = lab(ctx);
    // Level-3 Gene Lab -> 3 breeding slots, so two pairings can be active at once.
    const geneLabLot = ctx.db.select().from(schema.lots).all().find((l) => l.kind === 'gene_lab')!;
    ctx.db.update(schema.lots).set({ level: 3 }).where(eq(schema.lots.id, geneLabLot.id)).run();

    const { a, b } = pair(ctx, lot.id);
    const btn1 = await pairingClick(ctx, a.id, b.id);
    await breedBtn.execute(ctx, btn1.asChatInput() as never);

    // The second pairing starts 10s later, so its readyAt is strictly later than the first's.
    ctx.setNow(10_000);
    const c = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'dryosaurus', lotId: lot.id, lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    const d = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'othnielia', lotId: lot.id, lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    const btn2 = await pairingClick(ctx, c.id, d.id);
    await breedBtn.execute(ctx, btn2.asChatInput() as never);
    expect(ctx.db.select().from(schema.breedings).all()).toHaveLength(2);

    // Past both readyAt values: both pairings are ready.
    ctx.setNow(BREED_MS.common + 10_000);

    const claim1 = fakeCommand({ name: 'breed', sub: 'claim', user: 'u1' });
    await breedCmd.execute(ctx, claim1.asChatInput());
    const claimedFirst = ctx.db.select().from(schema.breedings).all().find((r) => r.claimedAt !== null)!;
    expect(claimedFirst.parentA).toBe(a.id);   // the OLDER pairing was claimed first
    expect(JSON.stringify(claim1.replies[0])).toMatch(/1 more pairing/);

    const claim2 = fakeCommand({ name: 'breed', sub: 'claim', user: 'u1' });
    await breedCmd.execute(ctx, claim2.asChatInput());
    expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(2);
    expect(JSON.stringify(claim2.replies[0])).not.toMatch(/more pairing/);
  });
});

describe('claimPayload', () => {
  it('thumbnails the new egg with the face seeded on its own row id', () => {
    const p = claimPayload({
      rarity: 'rare', traits: [], upgraded: false, speciesName: null, remaining: 0, eggId: 7,
      userId: 'u1',
    });
    // Seeded on the egg's row id, so this is egg #7's face rather than the base.
    // The variant is deterministic — the same id always resolves here.
    expect(p.embeds[0].toJSON().thumbnail?.url).toBe('attachment://rare-v3.webp');
    expect(p.files!.map((f) => f.name)).toContain('rare-v3.webp');
  });

  it('banners the lab on the viewer, a different seed from the egg thumbnail', () => {
    // Two seeds in one builder, keying two different things: eggId picks the egg's face,
    // userId picks the player's Gene Lab.
    const p = claimPayload({
      rarity: 'rare', traits: [], upgraded: false, speciesName: null, remaining: 0, eggId: 7,
      userId: 'u1',
    });
    expect(p.embeds[0].toJSON().image?.url).toBe('attachment://gene_lab-v2.webp');
    // Call order is upload order: banner first, egg thumbnail second.
    expect(p.files!.map((f) => f.name)).toEqual(['gene_lab-v2.webp', 'rare-v3.webp']);
  });
});

// One seed guard per gene_lab call site, not one per banner base. All three builders ship
// the same base and resolve to the same face for a given player, so a single shared pin
// would go green with the seed deleted from two of the three — the argument at the CALL
// SITE is what a refactor drops, so each site needs its own assertion.
describe('the Gene Lab banner is seeded at every builder that ships it', () => {
  it('confirmPayload banners the lab on the viewer', () => {
    const p = confirmPayload({
      quote: 'sample', aId: 1, bId: 2, aName: 'A', bName: 'B', aTraits: [], bTraits: [],
      rarity: 'common', fee: 100, durationMs: 3_600_000, upgradeChance: 0.1, userId: 'u1',
    });
    expect(p.embeds[0].toJSON().image?.url).toBe('attachment://gene_lab-v2.webp');
    expect(p.files!.map((f) => f.name)).toEqual(['gene_lab-v2.webp']);
  });

  it('statusPayload banners the lab on the viewer, including with no pairings', () => {
    // Empty rows on purpose: the banner attaches on the no-pairings branch too, so this
    // needs no breeding fixture at all.
    const p = statusPayload([], 'u1');
    expect(p.embeds[0].toJSON().image?.url).toBe('attachment://gene_lab-v2.webp');
    expect(p.files!.map((f) => f.name)).toEqual(['gene_lab-v2.webp']);
  });
});

describe('breed:claim button', () => {
  it('claims for the owner and replies privately with the egg', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const lot = lab(ctx);
    const { a, b } = pair(ctx, lot.id);
    const confirmBtn = await pairingClick(ctx, a.id, b.id);
    await breedBtn.execute(ctx, confirmBtn.asChatInput() as never);
    const breeding = ctx.db.select().from(schema.breedings).all()[0];

    ctx.setNow(BREED_MS.common);
    const claimBtn = fakeButton({ customId: `breed:claim:${breeding.id}`, user: 'u1' });
    await breedBtn.execute(ctx, claimBtn.asChatInput() as never);

    const eggs = ctx.db.select().from(schema.eggs).all();
    expect(eggs).toHaveLength(1);
    expect(replyText(claimBtn.replies[0])).toMatch(/Claimed/);
    expect(replyText(claimBtn.replies[0])).toContain(eggs[0].rarity);
    expect(replyText(claimBtn.replies[0])).toContain(`/incubate egg:${eggs[0].id}`);
    // The claim also flipped the breeding row — a second click hits the stale-claim
    // branch below rather than minting a second egg.
    expect(ctx.db.select().from(schema.breedings).all()[0].claimedAt).not.toBeNull();
  });

  it('rejects a non-integer claim id with an invalid-link ephemeral, never reaching the DB', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const btn = fakeButton({ customId: 'breed:claim:not-a-number', user: 'u1' });
    await breedBtn.execute(ctx, btn.asChatInput() as never);
    expect(replyText(btn.replies[0])).toMatch(/invalid/i);
  });

  it('reports the already-claimed error on a stale click (button clicked twice)', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const lot = lab(ctx);
    const { a, b } = pair(ctx, lot.id);
    const confirmBtn = await pairingClick(ctx, a.id, b.id);
    await breedBtn.execute(ctx, confirmBtn.asChatInput() as never);
    const breeding = ctx.db.select().from(schema.breedings).all()[0];
    ctx.setNow(BREED_MS.common);

    const claim1 = fakeButton({ customId: `breed:claim:${breeding.id}`, user: 'u1' });
    await breedBtn.execute(ctx, claim1.asChatInput() as never);

    // The notification's button is still live in Discord after the first claim —
    // clicking it again is exactly the stale-click case these buttons make more likely.
    const claim2 = fakeButton({ customId: `breed:claim:${breeding.id}`, user: 'u1' });
    await breedBtn.execute(ctx, claim2.asChatInput() as never);
    expect(replyText(claim2.replies[0])).toMatch(/already been claimed/);
    expect(ctx.db.select().from(schema.eggs).all()).toHaveLength(1);   // no second egg minted
  });
});

describe('/splice autocomplete', () => {
  it('excludes a locked and an escaped dino outright, but keeps a Mythic visible', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    const ok = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    const escaped = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0, escapedAt: 0,
    }).returning().get();
    // spliceDino places no rarity gate (unlike breeding/trading), so a Mythic must
    // stay listed — hiding it here would be a UI restriction the service itself
    // does not enforce.
    const mythic = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'indominus', lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    const locked = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    ctx.db.insert(schema.breedings).values({
      userId: 'u1', parentA: locked.id, parentB: locked.id, rarity: 'common', startedAt: 0, readyAt: 999,
    }).run();

    const i = fakeAutocomplete({ name: 'splice', user: 'u1', focused: { name: 'dino', value: '' } });
    await spliceCmd.autocomplete!(ctx, i.asAutocomplete());
    const values = (i.replies[0] as Array<{ value: number }>).map((c) => c.value);
    expect(values).toContain(ok.id);
    expect(values).toContain(mythic.id);
    expect(values).not.toContain(escaped.id);
    expect(values).not.toContain(locked.id);
  });

  it('responds empty for an unknown player and creates no user row', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    const i = fakeAutocomplete({ name: 'splice', user: 'ghost', focused: { name: 'dino', value: '' } });
    await spliceCmd.autocomplete!(ctx, i.asAutocomplete());
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
    expect(i.replies[0]).toEqual([]);
  });
});

describe('/splice', () => {
  it('previews without charging, then the confirm button commits', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    ctx.economy.apply('u1', { shards: 100 }, 'test', 0);
    const d = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0, traits: ['prolific', 'savage'],
    }).returning().get();

    const i = fakeCommand({ name: 'splice', user: 'u1', options: { dino: d.id, slot: 1 } });
    await spliceCmd.execute(ctx, i.asChatInput());
    // Preview only — nothing charged, nothing mutated.
    expect(ctx.db.select().from(schema.users).all()[0].shards).toBe(100);
    expect(ctx.db.select().from(schema.dinos).all()[0].traits).toEqual(['prolific', 'savage']);

    const btn = previewClick(i);
    await spliceBtn.execute(ctx, btn.asChatInput() as never);
    expect(ctx.db.select().from(schema.users).all()[0].shards).toBe(100 - SPLICE_SHARD_COST);
    const after = ctx.db.select().from(schema.dinos).all()[0].traits;
    expect(after[1]).toBe('savage');
  });

  it('rejects a confirm for a dino the clicker does not own', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    ctx.economy.apply('u1', { shards: 100 }, 'test', 0);
    const d = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0, traits: ['prolific'],
    }).returning().get();
    getOrCreateUser(ctx, 'u2', 'u2');

    const preview = fakeCommand({ name: 'splice', user: 'u1', options: { dino: d.id, slot: 1 } });
    await spliceCmd.execute(ctx, preview.asChatInput());
    const btn = previewClick(preview, 'u2');
    await spliceBtn.execute(ctx, btn.asChatInput() as never);
    expect(replyText(btn.replies[0])).toMatch(/do not own/);
    // Untouched: neither the trait nor u1's shards moved.
    expect(ctx.db.select().from(schema.dinos).all()[0].traits).toEqual(['prolific']);
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!.shards).toBe(100);
  });

  it('refuses in the preview when the dino is locked', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    ctx.economy.apply('u1', { shards: 100 }, 'test', 0);
    const d = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0,
    }).returning().get();
    ctx.db.insert(schema.breedings).values({
      userId: 'u1', parentA: d.id, parentB: d.id, rarity: 'common', startedAt: 0, readyAt: 999,
    }).run();

    const i = fakeCommand({ name: 'splice', user: 'u1', options: { dino: d.id, slot: 1 } });
    await spliceCmd.execute(ctx, i.asChatInput());
    expect(replyText(i.replies[0])).toMatch(/busy|locked/i);
  });

  it('refuses in the preview without enough shards', async () => {
    const ctx = makeCtx({ nowMs: 0 });
    getOrCreateUser(ctx, 'u1', 'u1');
    const d = ctx.db.insert(schema.dinos).values({
      userId: 'u1', speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0,
    }).returning().get();

    const i = fakeCommand({ name: 'splice', user: 'u1', options: { dino: d.id, slot: 1 } });
    await spliceCmd.execute(ctx, i.asChatInput());
    expect(replyText(i.replies[0])).toMatch(/shards/i);
  });
});

describe('splice eligibility and cost', () => {
  it('rejects an expired resident at preview or confirmation before spending shards', async () => {
    const ctx = makeCtx();
    const { a } = pair(ctx, lab(ctx).id);
    ctx.economy.apply('u1', { shards: 100 }, 'seed', 0);
    const preview = () => fakeCommand({ name: 'splice', user: 'u1', options: { dino: a.id, slot: 1 } });
    const early = preview();
    ctx.setNow(40 * 3_600_000 - 1);
    await spliceCmd.execute(ctx, early.asChatInput());
    expect(JSON.stringify(early.replies)).toContain('splice:confirm');
    const state = () => [schema.users, schema.txLog, schema.dinos].map(table => ctx.db.select().from(table).all());
    const before = state();
    ctx.setNow(ctx.now() + 1);
    const button = previewClick(early);
    await spliceBtn.execute(ctx, button.asChatInput() as never);
    expect(replyText(button.replies[0])).toContain('escaped');
    const late = preview();
    await spliceCmd.execute(ctx, late.asChatInput());
    expect(replyText(late.replies[0])).toContain('escaped');
    expect(state()).toEqual(before);
  });

  it('quotes the splice cost and the shard balance', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'u1');
    const dino = ctx.db.insert(schema.dinos)
      .values({ userId: 'u1', speciesId: 'triceratops', hunger: 100, lastFedAt: 0, hatchedAt: 0, traits: [] })
      .returning().get();
    ctx.db.update(schema.users).set({ shards: 15 }).where(eq(schema.users.discordId, 'u1')).run();
    const preview = fakeCommand({ name: 'splice', user: 'u1', options: { dino: dino.id, slot: 1 } });
    await spliceCmd.execute(ctx, preview.asChatInput());
    ctx.db.update(schema.users).set({ shards: 3 }).where(eq(schema.users.discordId, 'u1')).run();
    const b = previewClick(preview);
    await spliceBtn.execute(ctx, b.asChatInput() as never);
    // Class 1: SPLICE_SHARD_COST is the flat literal 15 in src/data/breeding.ts. Pinned as a
    // literal on purpose — SPLICE_SHARD_COST is imported by this file but deliberately not
    // interpolated, so a silent change to the constant fails here instead of passing.
    expect(replyText(b.replies[0]))
      .toBe('Not enough shards — this splice costs 15, you have 3 (12 short).');
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!.shards).toBe(3);
  });
});
