import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { MessageFlags } from 'discord.js';
import { fakeButton, fakeCommand, fakeSelect, makeCtx, replyText, testRegistry } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { buildLot, breedingSlots, getOrCreateUser, pendingIncome } from '../src/modules/park/service.js';
import { replacementQuote, replacementOptions } from '../src/modules/park/replacement.js';
import { SEASON_DAYS } from '../src/core/world.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { readStat } from '../src/core/stats.js';

let ctx: ReturnType<typeof makeCtx>;
const uid = 'owner';
const cash = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, uid)).get()!.cash;
const lots = () => ctx.db.select().from(schema.lots).all();
beforeEach(() => {
  ctx = makeCtx();
  getOrCreateUser(ctx, uid, uid);
  ctx.db.update(schema.users).set({ cash: 50_000, ratingHighWater: 950 }).run();
  for (let i = 0; i < 10; i++) {
    const last = i === 9;
    ctx.db.insert(schema.lots).values({ userId: uid, type: 'paddock', kind: last ? 'carnivore_paddock' : 'herbivore_paddock',
      name: last ? 'Carnivore Paddock' : 'Herbivore Paddock', level: last ? 3 : 1, decor: last ? ['fern', 'fern'] : [] }).run();
  }
});
afterEach(() => ctx.db.$client.close());

function resident(lotId: number, escapedAt: number | null = null) {
  ctx.db.insert(schema.dinos).values({ userId: uid, speciesId: 'triceratops', lotId, escapedAt, hunger: 100, lastFedAt: 0, hatchedAt: 0 }).run();
}

async function openMenu(kind = 'gene_lab') {
  const cmd = fakeCommand({ name: 'build', user: uid, options: { kind } });
  await routeInteraction(ctx, testRegistry, cmd.asInteraction());
  const menu = JSON.parse(JSON.stringify(cmd.replies[0]));
  expect(menu.flags).toBe(MessageFlags.Ephemeral);
  const control = menu.components[0].components[0];
  const values = control.options.map((o: { value: string }) => o.value);
  return { customId: control.custom_id as string, values: values as string[] };
}
async function confirmCard(kind = 'gene_lab') {
  const { customId, values } = await openMenu(kind);
  const picker = fakeSelect({ customId, user: uid, values: ['10'], options: values });
  await routeInteraction(ctx, testRegistry, picker.asInteraction());
  expect(picker.replyKinds).toEqual(['reply']);
  const card = JSON.parse(JSON.stringify(picker.replies[0]));
  return { button: card.components[0].components[0].custom_id as string, content: card.content as string, values, customId };
}
async function click(id: string, user = uid) {
  const btn = fakeButton({ customId: id, user });
  await routeInteraction(ctx, testRegistry, btn.asInteraction());
  return btn;
}

describe('full-park facility replacement', () => {
  it('shows the permanent losses privately, then buys the Gene Lab once', async () => {
    resident(1);
    resident(2, 0);
    const { button, content, values } = await confirmCard();
    expect(values).not.toContain('1');
    expect(values).not.toContain('2');
    for (const term of ['Carnivore Paddock #10', 'level 3', 'level 1 Gene Lab', '20,000 cash', '2× Fern Cluster', 'last Carnivore Paddock']) {
      expect(content).toContain(term);
    }
    expect(replyText((await click(button, 'visitor')).replies[0])).toContain('your own park');
    expect(cash()).toBe(50_000);
    expect(breedingSlots(lots())).toBe(0);
    await Promise.all([click(button), click(button)]);
    expect(cash()).toBe(30_000);
    expect(lots()).toHaveLength(10);
    expect(lots().some(lot => lot.id === 10)).toBe(false);
    expect(lots().find(lot => lot.kind === 'gene_lab')).toMatchObject({ level: 1, decor: [] });
    expect(breedingSlots(lots())).toBe(1);
    expect(readStat(ctx, uid, 'lots_built')).toBe(1);
    expect(ctx.db.select().from(schema.txLog).all()).toMatchObject([{ cashDelta: -20_000, reason: 'replace-lot:10:carnivore_paddock:3:2:gene_lab' }]);
  });

  it.each(['occupied', 'already replaced', 'wrong player', 'unoffered lot', 'different message', 'multiple lots', 'disabled', 'invalid decor'])(
    'keeps a rejected %s selection from opening a new board or season', async reason => {
      ctx.config.modules.daily = true;
      const rollover = 691 * SEASON_DAYS * 86_400_000;
      ctx.setNow(rollover - 60_000);
      const { values, button, customId } = await confirmCard();
      if (reason === 'occupied') resident(10);
      if (reason === 'already replaced') await click(button);
      if (reason === 'wrong player') getOrCreateUser(ctx, 'other', 'Other keeper');
      if (reason === 'invalid decor') {
        ctx.db.update(schema.lots).set({ decor: ['invalid item'] }).where(eq(schema.lots.id, 10)).run();
      }

      ctx.setNow(rollover + 60_000);
      const picker = fakeSelect({
        customId, ephemeral: true, options: values,
        user: reason === 'wrong player' ? 'other' : uid,
        values: reason === 'unoffered lot' ? ['11'] : reason === 'multiple lots' ? ['10', '9'] : ['10'],
        componentIds: reason === 'different message' ? ['replace:owner:food_court'] : undefined,
      });
      if (reason === 'disabled') Object.assign(picker.asInteraction(), { component: { disabled: true } });
      const changes = () => ctx.db.$client.prepare('SELECT total_changes() AS n').get();
      const before = changes();
      const preDispatch = vi.fn(dailyRouterHooks.preDispatch!);
      const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
      await routeInteraction(ctx, testRegistry, picker.asInteraction(), { preDispatch, postDispatch });
      expect(preDispatch).not.toHaveBeenCalled();
      expect(postDispatch).not.toHaveBeenCalled();
      expect(changes()).toEqual(before);
      if (['occupied', 'already replaced', 'wrong player', 'invalid decor'].includes(reason)) {
        expect(picker.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
        expect(picker.replies[0]).not.toHaveProperty('components');
      } else {
        expect(picker.deferOpts).toHaveLength(1);
        expect(picker.replies).toHaveLength(0);
      }
    },
  );

  it('prepares a new park during its first build command with no pre-existing park to refresh', async () => {
    ctx.config.modules.daily = true;
    const cmd = fakeCommand({ name: 'build', user: 'new', options: { kind: 'herbivore_paddock' } });
    const preDispatch = vi.fn(dailyRouterHooks.preDispatch!);
    const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), { preDispatch, postDispatch });
    expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(preDispatch).toHaveBeenCalledOnce();
    expect(postDispatch).not.toHaveBeenCalled();
    expect(ctx.db.select().from(schema.dailyQuests).get()?.userId).toBe('new');
    expect(ctx.db.select().from(schema.seasonProgress).get()?.userId).toBe('new');
  });

  it('does not mix a full park snapshot with a replacement menu for a new park', async () => {
    const cmd = fakeCommand({ name: 'build', user: uid, options: { kind: 'gene_lab' } });
    // The slash handler reads the kind after its initial lot snapshot. Keep
    // every lot identical so only the change of park can invalidate the menu.
    const options = cmd.asChatInput().options;
    const change = vi.spyOn(options, 'getString').mockImplementationOnce(() => {
      ctx.db.update(schema.users).set({ parkInstance: 'changed-between-reads' }).run();
      return 'gene_lab';
    });
    ctx.config.modules.daily = true;
    const preDispatch = vi.fn(dailyRouterHooks.preDispatch!);
    const postDispatch = vi.fn(dailyRouterHooks.postDispatch!);
    await routeInteraction(ctx, testRegistry, cmd.asInteraction(), { preDispatch, postDispatch });
    expect(change).toHaveBeenCalled();
    expect(preDispatch).not.toHaveBeenCalled();
    expect(postDispatch).not.toHaveBeenCalled();
    expect(ctx.db.select().from(schema.dailyQuests).all()).toEqual([]);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toEqual([]);
    expect(cmd.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/build') });
    expect(cmd.replies[0]).not.toHaveProperty('components');
  });

  it.each(['old format', 'park changed', 'price changed'])('asks for a fresh menu before progress when %s', async reason => {
    ctx.config.modules.daily = true;
    const { customId, values } = await openMenu();
    if (reason === 'park changed') ctx.db.update(schema.users).set({ parkInstance: 'other-park' }).run();
    const id = reason === 'old format' ? 'replace:owner:gene_lab'
      : reason === 'price changed' ? customId.replace(/:20000$/, ':19000') : customId;
    const picker = fakeSelect({ customId: id, user: uid, values: ['10'], options: values, ephemeral: true });
    const before = ctx.db.select().from(schema.users).get();
    await routeInteraction(ctx, testRegistry, picker.asInteraction(), dailyRouterHooks);
    expect(picker.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/build') });
    expect(picker.replies[0]).not.toHaveProperty('components');
    expect(ctx.db.select().from(schema.users).get()).toEqual(before);
    expect(ctx.db.select().from(schema.seasonProgress).all()).toEqual([]);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toEqual([]);
  });

  it('keeps a successful receipt when an earlier menu selection arrives late', async () => {
    const { button, values, customId } = await confirmCard();
    const paid = await click(button);
    expect(paid.replyKinds).toEqual(['update']);
    const late = fakeSelect({ customId, user: uid, values: ['10'], options: values });
    await routeInteraction(ctx, testRegistry, late.asInteraction());
    expect(late.replyKinds).toEqual(['reply']);
    expect(late.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('no longer available') });
    expect(cash()).toBe(30_000);
  });

  it('keeps a paid receipt separate from a second preview that finishes sending later', async () => {
    const { button, values, customId } = await confirmCard();
    const picker = fakeSelect({ customId, user: uid, values: ['10'], options: values });
    const interaction = picker.asInteraction();
    if (!interaction.isStringSelectMenu()) throw new Error('expected a select');
    const send = interaction.reply.bind(interaction);
    let started!: () => void;
    let resume!: () => void;
    const initial = new Promise<void>(resolve => { started = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(interaction, 'reply').mockImplementationOnce(async payload => {
      started();
      await release;
      return send(payload);
    });
    const preview = routeInteraction(ctx, testRegistry, interaction);
    await initial;
    try {
      const paid = await click(button);
      expect(paid.replyKinds).toEqual(['update']);
      expect(replyText(paid.replies[0])).toContain('Replaced paddock #10');
    } finally {
      resume();
      await preview;
    }
    expect(picker.replyKinds).toEqual(['reply']);
    expect(picker.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(1);
  });

  it('shows distinct retired decorations by their stored IDs', async () => {
    ctx.db.update(schema.lots).set({ decor: ['old_fern', 'old_fern', 'red_fern'] }).where(eq(schema.lots.id, 10)).run();
    const { content } = await confirmCard();
    expect(content).toContain('2× Retired (`old_fern`), 1× Retired (`red_fern`)');
  });

  it.each([
    ['wrong list shape', 'null'],
    ['mixed types', '[null,"null"]'],
    ['unreadable retired name', '["retired:name"]'],
    ['excessive loss list', JSON.stringify(Array.from({ length: 120 }, (_, i) => 'retired_' + i))],
  ])('declines a replacement with %s before issuing a payment button', async (_label, json) => {
    ctx.db.$client.prepare('UPDATE lots SET decor = ? WHERE id = ?').run(json, 10);
    const { customId, values } = await openMenu();
    const picker = fakeSelect({ customId, user: uid, values: ['10'], options: values });
    await routeInteraction(ctx, testRegistry, picker.asInteraction());
    expect(picker.replyKinds).toEqual(['reply']);
    expect(picker.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('ask the bot owner') });
    expect(picker.replies[0]).not.toHaveProperty('components');
    expect(cash()).toBe(50_000);
    expect(lots()).toHaveLength(10);
  });

  it('looks up every linked resident using the lot index', () => {
    const plan = ctx.db.$client.prepare('EXPLAIN QUERY PLAN SELECT DISTINCT lot_id FROM dinos WHERE lot_id IN (?, ?)').all(1, 10);
    expect(plan).toEqual(expect.arrayContaining([expect.objectContaining({ detail: expect.stringMatching(/SEARCH dinos USING COVERING INDEX dinos_lot\b/) })]));
  });

  it.each(['herbivore', 'carnivore'])('warns about losing the final matching paddock for %s dinosaurs', async diet => {
    if (diet === 'herbivore') {
      ctx.db.update(schema.lots).set({ kind: 'carnivore_paddock', name: 'Carnivore Paddock' }).run();
      ctx.db.update(schema.lots).set({ kind: 'herbivore_paddock', name: 'Herbivore Paddock' }).where(eq(schema.lots.id, 10)).run();
    }
    const { content } = await confirmCard();
    expect(content).toContain('At ten lots you cannot build another matching paddock for this diet.');
    expect(content).toContain('Dinosaurs in an off-diet paddock earn less and escape sooner.');
  });

  it('preserves any resident linked to the lot and charges the listed price for a facility', async () => {
    const { button } = await confirmCard();
    getOrCreateUser(ctx, 'other', 'other');
    resident(10);
    ctx.db.update(schema.dinos).set({ userId: 'other' }).run();
    expect(replyText((await click(button)).replies[0])).toContain('no longer available');
    expect(cash()).toBe(50_000);
    ctx.db.update(schema.dinos).set({ lotId: null }).run();
    ctx.db.$client.prepare('UPDATE users SET starter_paddock = ? WHERE discord_id = ?').run('gene_lab', uid);
    await click((await confirmCard()).button);
    expect(cash()).toBe(30_000);
    expect(readStat(ctx, uid, 'lots_built')).toBe(1);
  });

  it.each(['resident', 'decor', 'level', 'shortfall', 'another builder', 'park changed'] as const)(
    'rechecks %s before removing the selected paddock', async change => {
      const { button } = await confirmCard();
      const target = eq(schema.lots.id, 10);
      if (change === 'resident') resident(10);
      if (change === 'decor') ctx.db.update(schema.lots).set({ decor: ['fern', 'boulder'] }).where(target).run();
      if (change === 'level') ctx.db.update(schema.lots).set({ level: 4 }).where(target).run();
      if (change === 'shortfall') ctx.db.update(schema.users).set({ cash: 19_999 }).run();
      if (change === 'another builder') ctx.db.update(schema.lots).set({ kind: 'gene_lab', type: 'facility' }).where(eq(schema.lots.id, 1)).run();
      if (change === 'park changed') ctx.db.update(schema.users).set({ parkInstance: 'new-instance' }).run();
      const before = lots();
      const balance = cash();
      const answer = await click(button);
      expect(answer.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(lots()).toEqual(before);
      expect(cash()).toBe(balance);
      expect(readStat(ctx, uid, 'lots_built')).toBe(0);
      expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
    },
  );

  it('keeps earlier slot gates and ordinary building intact', () => {
    ctx.db.update(schema.users).set({ ratingHighWater: 600 }).run();
    expect(replacementOptions(ctx, uid, 'gene_lab')).toBeUndefined();
    ctx.db.update(schema.users).set({ ratingHighWater: 950 }).run();
    expect(replacementOptions(ctx, uid, 'herbivore_paddock')).toBeUndefined();
    ctx.db.delete(schema.lots).where(eq(schema.lots.id, 10)).run();
    expect(replacementOptions(ctx, uid, 'gene_lab')).toBeUndefined();
    expect(buildLot(ctx, uid, 'gene_lab').kind).toBe('gene_lab');
    expect(ctx.db.select().from(schema.txLog).get()?.reason).toBe('build:gene_lab');
  });

  it('explains what to do when all ten paddocks are occupied', async () => {
    for (const lot of lots()) resident(lot.id);
    const cmd = fakeCommand({ name: 'build', user: uid, options: { kind: 'gene_lab' } });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction());
    expect(cmd.replies[0]).toMatchObject({ content: expect.stringContaining('/dino unassign'), flags: MessageFlags.Ephemeral });
    expect(cash()).toBe(50_000);
    expect(lots()).toHaveLength(10);
  });

  it('restores the entire old lot, wallet and progress if construction fails after debit', () => {
    const q = replacementQuote(ctx, uid, 'food_court', 10);
    const before = lots();
    ctx.db.$client.exec("CREATE TRIGGER fail_build BEFORE INSERT ON lots BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    expect(() => buildLot(ctx, uid, 'food_court', { replacement: { lotId: 10, key: q.key } })).toThrow('synthetic failure');
    expect(lots()).toEqual(before);
    expect(cash()).toBe(50_000);
    expect(readStat(ctx, uid, 'lots_built')).toBe(0);
    expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(0);
  });

  it('preserves accrued income and reports the committed replacement after a lost receipt', async () => {
    resident(1);
    ctx.setNow(4 * 3_600_000);
    const before = pendingIncome(ctx, uid);
    expect(before).toBeGreaterThan(0);
    const { button } = await confirmCard('food_court');
    const btn = fakeButton({ customId: button, user: uid });
    const interaction = btn.asInteraction();
    if (!interaction.isButton()) throw new Error('expected a button');
    vi.spyOn(interaction, 'update').mockRejectedValueOnce(new Error('lost reply'));
    await routeInteraction(ctx, testRegistry, interaction);
    expect(btn.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('8,000 cash') });
    expect(cash()).toBe(42_000);
    expect(pendingIncome(ctx, uid)).toBe(before);
    expect(lots().filter(lot => lot.kind === 'food_court')).toHaveLength(1);
  });
});
