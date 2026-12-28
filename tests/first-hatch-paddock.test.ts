import { parkControlKey } from '../src/modules/park/control-key.js';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/core/db/index.js';
import { readStat } from '../src/core/stats.js';
import { routeInteraction } from '../src/core/router.js';
import { LOT_SLOT_THRESHOLDS } from '../src/data/progression.js';
import { hatchEgg } from '../src/modules/hatchery/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { fakeButton, fakeCommand, fakeSelect, makeCtx, testRegistry } from './harness.js';

function setup() {
  const ctx = makeCtx();
  ctx.config.modules.park = true;
  getOrCreateUser(ctx, 'player', 'Player');
  return ctx;
}

function egg(ctx: ReturnType<typeof makeCtx>, speciesId: string) {
  return ctx.db.insert(schema.eggs).values({ userId: 'player', source: 'expedition', speciesId,
    rarity: 'common', obtainedAt: 0, incubationStartedAt: 0, hatchesAt: 0 }).returning().get().id;
}

describe('first-hatch paddock', () => {
  it.each([['triceratops','herbivore_paddock'], ['velociraptor','carnivore_paddock']])(
    'gives %s an appropriate lot and a real assignment control', async (species, kind) => {
      const ctx = setup();
      const id = egg(ctx, species);
      const click = fakeButton({ customId: `hatch:crack:${id}`, user: 'player' });
      await routeInteraction(ctx, testRegistry, click.asInteraction());
      const lot = ctx.db.select().from(schema.lots).get()!;
      expect(lot).toMatchObject({ kind, level: 1, userId: 'player' });
      expect(JSON.stringify(click.replies[0])).toContain('Your free');
      const dino = ctx.db.select().from(schema.dinos).get()!;
      expect(dino.lotId).toBeNull();
      const payload = JSON.stringify(click.replies[0]);
      const assign = payload.match(/park:assign[^"]+/)?.[0];
      expect(assign).toBeDefined();
      ctx.setNow(ctx.now() + 7 * 86_400_000);
      const move = fakeButton({ customId: assign!, user: 'player' });
      await routeInteraction(ctx, testRegistry, move.asInteraction());
      expect(ctx.db.select().from(schema.dinos).get()).toMatchObject({
        lotId: lot.id, lastFedAt: ctx.now(), hunger: 100, escapedAt: null,
      });
      expect(() => hatchEgg(ctx, 'player', id)).toThrow(/own that egg/);
      hatchEgg(ctx, 'player', egg(ctx, species));
      expect(ctx.db.select().from(schema.lots).all()).toHaveLength(1);
      expect(ctx.db.select().from(schema.users).get()?.cash).toBe(500);
      expect(readStat(ctx, 'player', 'lots_built')).toBe(0);
      expect(readStat(ctx, 'player', 'eggs_hatched')).toBe(2);
    });

  it('keeps the first diet when full, and repeated claims in another guild spend nothing', async () => {
    const ctx = setup();
    for (let i = 0; i < 3; i++) ctx.db.insert(schema.lots).values({
      userId: 'player', type: 'paddock', kind: 'herbivore_paddock', name: 'Herbivore Paddock',
    }).run();
    const claim = async (guildId: string) => {
      const cmd = fakeCommand({ name: 'park', sub: 'claim-paddock', user: 'player', guild: guildId });
      await routeInteraction(ctx, testRegistry, cmd.asInteraction());
      return JSON.stringify(cmd.replies);
    };
    expect(hatchEgg(ctx, 'player', egg(ctx, 'velociraptor')).reservedPaddock).toBe('Carnivore Paddock');
    hatchEgg(ctx, 'player', egg(ctx, 'triceratops'));
    expect(await claim('a')).toContain('saved');
    expect(ctx.db.select().from(schema.lots).all()).toHaveLength(3);
    ctx.db.update(schema.users).set({ ratingHighWater: LOT_SLOT_THRESHOLDS[0] }).run();
    expect(await claim('b')).toContain('Your free');
    expect(await claim('a')).toContain('no saved');
    expect(ctx.db.select().from(schema.lots).all().map(l => l.kind)).toEqual([
      'herbivore_paddock','herbivore_paddock','herbivore_paddock','carnivore_paddock',
    ]);
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(500);
  });

  it.each([false, true])('the Lots menu binds its zero-cash price to the park (reset: %s)', async reset => {
    const ctx = setup();
    ctx.db.update(schema.users).set({ starterPaddock: 'carnivore_paddock' }).run();
    const select = fakeSelect({ customId: `park:build:player:${parkControlKey(ctx, 'player')}`, user: 'player',
      values: ['carnivore_paddock'], options: ['carnivore_paddock'] });
    await routeInteraction(ctx, testRegistry, select.asInteraction());
    const quote = JSON.stringify(select.replies[0]);
    expect(quote).toContain('**0** cash');
    const confirm = quote.match(/park:construct:player:carnivore_paddock:0:0:[A-Za-z0-9_-]+/)![0];
    if (reset) adminReset(ctx, 'player');
    const click = fakeButton({ customId: confirm, user: 'player' });
    await routeInteraction(ctx, testRegistry, click.asInteraction());
    expect(ctx.db.select().from(schema.lots).all()).toHaveLength(reset ? 0 : 1);
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(500);
    expect(ctx.db.select().from(schema.users).get()?.starterPaddock).toBe(reset ? 'carnivore_paddock' : null);
    expect(readStat(ctx, 'player', 'lots_built')).toBe(0);
  });

  it('refuses a stale free construction quote without falling back to a paid build', async () => {
    const ctx = setup();
    ctx.economy.apply('player', { cash: 5000 }, 'fixture', 0);
    const quote = `park:construct:player:herbivore_paddock:0:0:${parkControlKey(ctx, 'player')}`;
    const button = fakeButton({ customId: quote, user: 'player', componentIds: [quote] });
    await routeInteraction(ctx, testRegistry, button.asInteraction());
    expect(JSON.stringify(button.replies)).toContain('free paddock is no longer available');
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(5500);
    expect(ctx.db.select().from(schema.lots).all()).toHaveLength(0);
  });

  it('requires a fresh confirmation if a paid quote becomes free', async () => {
    const ctx = setup();
    ctx.db.update(schema.users).set({ starterPaddock: 'carnivore_paddock' }).run();
    const button = fakeButton({ customId: `park:construct:player:carnivore_paddock:0:2000:${parkControlKey(ctx, 'player')}`, user: 'player' });
    await routeInteraction(ctx, testRegistry, button.asInteraction());
    expect(JSON.stringify(button.replies)).toContain('now free');
    expect(ctx.db.select().from(schema.users).get()?.starterPaddock).toBe('carnivore_paddock');
    expect(ctx.db.select().from(schema.lots).all()).toHaveLength(0);
  });

  it('rejects an obsolete paid price and the previous unpriced confirmation', async () => {
    const ctx = setup();
    ctx.economy.apply('player', { cash: 5000 }, 'fixture', 0);
    const key = parkControlKey(ctx, 'player');
    for (const [id, hint] of [
      [`park:construct:player:carnivore_paddock:0:1500:${key}`, 'price changed'],
      ['park:buildyes:player:carnivore_paddock:0', 'fresh build quote'],
      ['park:starteryes:player:carnivore_paddock:0:outdated', 'fresh build quote'],
    ]) {
      const b = fakeButton({ customId: id, user: 'player' });
      await routeInteraction(ctx, testRegistry, b.asInteraction());
      expect(JSON.stringify(b.replies)).toContain(hint);
    }
    expect(ctx.db.select().from(schema.users).get()?.cash).toBe(5500);
    expect(ctx.db.select().from(schema.lots).all()).toHaveLength(0);
  });

  it('expires a held Cancel button after deleting the park', async () => {
    const ctx = setup();
    const button = fakeButton({ customId: `park:buildno:player:${parkControlKey(ctx, 'player')}`, user: 'player' });
    expect(resolveDeletion(ctx, 'player', beginDeletion(ctx, 'player')!, true)).toBe('deleted');
    await routeInteraction(ctx, testRegistry, button.asInteraction());
    expect(JSON.stringify(button.replies)).toContain('/park view');
    expect(ctx.db.select().from(schema.users).all()).toEqual([]);
  });

  it('rolls the entire hatch back when creating the free lot fails and retries once', () => {
    const ctx = setup();
    const id = egg(ctx, 'triceratops');
    ctx.db.$client.exec("CREATE TRIGGER deny_lot BEFORE INSERT ON lots BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    expect(() => hatchEgg(ctx, 'player', id)).toThrow(/fixture/);
    expect(ctx.db.select().from(schema.eggs).get()?.id).toBe(id);
    expect(ctx.db.select().from(schema.dinos).all()).toEqual([]);
    expect(ctx.db.select().from(schema.speciesSeen).all()).toEqual([]);
    expect(ctx.db.select().from(schema.users).get()?.starterPaddock).toBe('awaiting_hatch');
    expect(readStat(ctx, 'player', 'eggs_hatched')).toBe(0);
    ctx.db.$client.exec('DROP TRIGGER deny_lot');
    expect(hatchEgg(ctx, 'player', id).starterLot?.kind).toBe('herbivore_paddock');
    adminReset(ctx, 'player');
    expect(hatchEgg(ctx, 'player', egg(ctx, 'triceratops')).starterLot).toBeUndefined();
    expect(ctx.db.select().from(schema.lots).all()).toEqual([]);
  });

  it('remembers the diet while park building is disabled; migrated players get ordinary hatches', () => {
    const ctx = setup();
    ctx.config.modules.park = false;
    expect(hatchEgg(ctx, 'player', egg(ctx, 'velociraptor')).reservedPaddock).toBe('Carnivore Paddock');
    expect(ctx.db.select().from(schema.lots).all()).toHaveLength(0);
    ctx.config.modules.park = true;
    ctx.db.update(schema.users).set({ starterPaddock: null }).where(eq(schema.users.discordId, 'player')).run();
    expect(hatchEgg(ctx, 'player', egg(ctx, 'triceratops')).starterLot).toBeUndefined();
  });
});
