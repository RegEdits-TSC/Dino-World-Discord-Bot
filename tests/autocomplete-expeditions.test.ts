import { MessageFlags } from 'discord.js';
import { describe, it, expect } from 'vitest';
import { makeCtx, fakeAutocomplete, fakeCommand } from './harness.js';
import { expeditionsModule } from '../src/modules/expeditions/index.js';
import { getOrCreateUser, openParkFromHub } from '../src/modules/park/service.js';
import { schema } from '../src/core/db/index.js';
import { eq } from 'drizzle-orm';

const cmd = () => expeditionsModule.commands[0];

describe('/expedition start site autocomplete', () => {
  it('unlocked sites first with cost and duration; locked tagged with the star requirement', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'u1');
    ctx.db.update(schema.users).set({ ratingHighWater: 300 }).where(eq(schema.users.discordId, 'u1')).run();
    const i = fakeAutocomplete({ name: 'expedition', sub: 'start', user: 'u1', focused: { name: 'site', value: '' } });
    await cmd().autocomplete!(ctx, i.asAutocomplete());
    const rows = i.replies[0] as Array<{ name: string; value: string }>;
    expect(rows.map((r) => r.value.split(':')[0])).toEqual(['coastal_dig', 'amber_ridge', 'frozen_cliffs', 'volcano_core',
      'abyssal_trench', 'containment_site', 'founders_park']);
    expect(rows[0].name).toBe('🧭 Coastal Dig — 200 cash, 15m');
    expect(rows[1].name).toBe('🧭 Amber Ridge — 1,000 cash, 1h');
    expect(rows[2].name).toBe('🧭 Frozen Cliffs — LOCKED, needs ★5.0');
    expect(rows[3].name).toBe('🧭 Volcano Core — LOCKED, needs ★8.0');
    expect(rows[4].name).toBe('🧭 Abyssal Trench — LOCKED, needs ★8.8');
    expect(rows[5].name).toBe('🧭 Containment Site — LOCKED, needs ★9.5');
    expect(rows[6].name).toBe('🧭 Founder\'s Park — LOCKED, needs ★10.0');
  });

  it('honours the selected reward terms or asks for a fresh choice before charging', async () => {
    const day = 86_400_000;
    const ctx = makeCtx({ nowMs: 13 * day });
    openParkFromHub(ctx, 'u1', 'Digger', ctx.now());
    ctx.setNow(14 * day);
    const ac = fakeAutocomplete({ name: 'expedition', sub: 'start', user: 'u1', focused: { name: 'site', value: 'coastal' } });
    await cmd().autocomplete!(ctx, ac.asAutocomplete());
    const [choice] = ac.replies[0] as Array<{ name: string; value: string }>;
    expect(choice.name).toContain('1.5× cash · eggs one rarity step lower');
    const start = async () => {
      const i = fakeCommand({ name: 'expedition', sub: 'start', user: 'u1', options: { site: choice.value } });
      await cmd().execute(ctx, i.asChatInput());
      return i.replies[0];
    };
    ctx.setNow(13 * day);
    expect(await start()).toMatchObject({ content: expect.stringContaining('cash bonus or egg odds changed') });
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(500);
    expect(ctx.db.select().from(schema.expeditions).all()).toEqual([]);
    ctx.setNow(14 * day);
    await start();
    expect(ctx.db.select().from(schema.expeditions).get()?.rewardTerms).toEqual({ expeditionCash: 1.5, expeditionOddsShift: -1 });
  });

  it('reports the shortfall for a quoted site and requires a new choice for a newly unlocked site', async () => {
    const ctx = makeCtx();
    openParkFromHub(ctx, 'u1', 'Digger', ctx.now());
    const ac = fakeAutocomplete({ name: 'expedition', sub: 'start', user: 'u1', focused: { name: 'site', value: '' } });
    await cmd().autocomplete!(ctx, ac.asAutocomplete());
    const choices = ac.replies[0] as Array<{ name: string; value: string }>;
    const submit = async (value: string) => {
      const i = fakeCommand({ name: 'expedition', sub: 'start', user: 'u1', options: { site: value } });
      await cmd().execute(ctx, i.asChatInput());
      return i.replies[0];
    };
    ctx.db.update(schema.users).set({ cash: 45 }).run();
    expect(await submit(choices[0].value)).toMatchObject({ flags: MessageFlags.Ephemeral,
      content: 'Not enough cash — Coastal Dig costs 200, you have 45 (155 short).' });
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(45);
    expect(choices[1].name).toContain('LOCKED');
    ctx.db.update(schema.users).set({ cash: 2000, ratingHighWater: 300 }).run();
    expect(await submit(choices[1].value)).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('was locked') });
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(2000);
    expect(ctx.db.select().from(schema.expeditions).all()).toEqual([]);
  });

  it('keeps a bare site ID as a direct order under the current terms', async () => {
    const ctx = makeCtx();
    openParkFromHub(ctx, 'u1', 'Digger', ctx.now());
    // An older picker returned this same literal for a locked site.
    const site = 'amber_ridge';
    ctx.db.update(schema.users).set({ cash: 2000, ratingHighWater: 300 }).run();
    const i = fakeCommand({ name: 'expedition', sub: 'start', user: 'u1', options: { site } });
    await cmd().execute(ctx, i.asChatInput());
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(1000);
    expect(ctx.db.select().from(schema.expeditions).get()).toMatchObject({ siteId: site, rewardTerms: { expeditionCash: 1, expeditionOddsShift: 0 } });
  });

  it('missing user row = high-water 0, no row created', async () => {
    const ctx = makeCtx();
    const i = fakeAutocomplete({ name: 'expedition', sub: 'start', user: 'ghost', focused: { name: 'site', value: '' } });
    await cmd().autocomplete!(ctx, i.asAutocomplete());
    const rows = i.replies[0] as Array<{ name: string }>;
    expect(rows[0].name).toBe('🧭 Coastal Dig — 200 cash, 15m');
    expect(rows.filter((r) => r.name.includes('LOCKED'))).toHaveLength(6);
    expect(ctx.db.select().from(schema.users).all()).toEqual([]);
  });

  // No test for the "wrong subcommand" branch of the autocomplete guard:
  // 'status' and 'claim' define zero options, so Discord can never focus
  // 'site' (or anything) on them — there is no builder-realistic fixture
  // that reaches that branch, and the harness now rejects unrealistic ones.
});
