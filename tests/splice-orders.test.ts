import { describe, expect, it, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import { makeCtx, fakeCommand, fakeButton, testRegistry, replyText } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { readStat } from '../src/core/stats.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { adminReset, adminReverse } from '../src/modules/admin/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';

function setup(ctx = makeCtx({ nowMs: 1000 })) {
  ctx.config.modules.daily = true;
  getOrCreateUser(ctx, 'owner', 'Park');
  ctx.economy.apply('owner', { shards: 100 }, 'seed', 0);
  const { id } = ctx.db.insert(schema.dinos).values({
    userId: 'owner', speciesId: 'triceratops', lastFedAt: 0, hatchedAt: 0, traits: ['hardy'],
  }).returning().get();
  const balance = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'owner')).get()?.shards;
  const animal = () => ctx.db.select().from(schema.dinos).where(eq(schema.dinos.id, id)).get()!;
  const preview = async () => {
    const command = fakeCommand({ name: 'splice', user: 'owner', guild: 'g', options: { dino: id, slot: 1 } });
    await routeInteraction(ctx, testRegistry, command.asInteraction(), dailyRouterHooks);
    const card = command.replies[0] as { flags?: number; components: Array<{toJSON(): {components: Array<{custom_id: string}>}}> };
    return { card, customId: card.components[0].toJSON().components[0].custom_id };
  };
  const click = (customId: string, messageId = 'preview-1', user = 'owner', ephemeral = true) =>
    fakeButton({ customId, user, guild: 'g', ephemeral, messageId });
  const run = (i: ReturnType<typeof click>, game = ctx) => routeInteraction(game, testRegistry, i.asInteraction(), dailyRouterHooks);
  return { ctx, id, preview, balance, animal, click, run };
}

describe('private splice orders', () => {
  it('reads the preview animal and its park key in the same transaction', async () => {
    const trace: string[] = [];
    const raw = new Database(':memory:', { verbose: sql => trace.push(String(sql)) });
    try {
      const { preview } = setup(makeCtx({ db: drizzle(raw, { schema }), nowMs: 1000 }));
      trace.length = 0;
      await preview();
      const animal = trace.findLastIndex(sql => /from "dinos"/i.test(sql) && sql.includes('"species_id"') && sql.includes('"id" ='));
      expect(animal).toBeGreaterThan(0);
      const key = trace.findIndex((sql, i) => i > animal && sql.includes('park_instance AS instance'));
      const start = trace.slice(0, key).findLastIndex(sql => /^(BEGIN|COMMIT|ROLLBACK)/i.test(sql));
      expect(key).toBeGreaterThan(0);
      expect(trace[start]).toMatch(/^BEGIN/i);
      expect(trace.slice(start, key).some(sql => /from "dinos"/i.test(sql))).toBe(true);
    } finally {
      raw.close();
    }
  });

  it('does not refresh a replacement park when the preview reply finishes late', async () => {
    const { ctx, id } = setup();
    const command = fakeCommand({ name: 'splice', user: 'owner', options: { dino: id, slot: 1 } });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const reply = vi.fn(() => pending);
    Object.assign(command.asInteraction(), { reply });
    const dispatched = routeInteraction(ctx, testRegistry, command.asInteraction(), dailyRouterHooks);
    expect(reply).toHaveBeenCalledOnce();
    adminReset(ctx, 'owner');
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = changes();
    finish();
    await dispatched;
    expect(changes()).toBe(before);
  });

  it('reopens the private receipt from the edited card without another action', async () => {
    const { ctx, preview, click, run, balance } = setup();
    const { card, customId } = await preview();
    expect(card.flags).toBe(MessageFlags.Ephemeral);
    expect(JSON.stringify(card)).toContain('Hardy');
    const confirm = click(customId);
    await run(confirm);
    expect(confirm.replyKinds).toEqual(['update']);
    const edited = confirm.replies[0] as typeof card;
    expect(JSON.stringify(edited)).toContain('View receipt');
    const receipt = edited.components[0].toJSON().components[0].custom_id;
    expect(receipt).not.toBe(customId);
    const read = click(receipt);
    await run(read);
    expect(read.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(JSON.stringify(read.replies)).toContain('No additional charge');
    expect(JSON.stringify(read.replies)).toContain('Hardy');
    for (const invalid of [click(receipt, 'other'), click(receipt, 'preview-1', 'other')]) {
      await run(invalid);
      expect(JSON.stringify(invalid.replies)).not.toContain('Hardy');
      expect(replyText(invalid.replies[0])).toContain('/splice');
    }
    expect(balance()).toBe(85);
    expect(readStat(ctx, 'owner', 'splices_done')).toBe(1);
  });

  it('charges once across two clicks and recovers the original result after another roll and restart', async () => {
    const { ctx, preview, click, run, balance, animal } = setup();
    const { customId } = await preview();
    const first = click(customId), second = click(customId);
    await Promise.all([run(first), run(second)]);
    expect(balance()).toBe(85);
    expect(readStat(ctx, 'owner', 'splices_done')).toBe(1);
    expect(JSON.stringify(second.replies)).toContain('No additional charge');
    const original = animal().traits;
    const next = await preview();
    await run(click(next.customId, 'preview-2'));
    expect(balance()).toBe(70);
    expect(animal().traits).not.toEqual(original);
    const restart = makeCtx({ db: ctx.db, nowMs: 86_401_000, rng: vi.fn(() => 0) });
    restart.config.modules.daily = true;
    const replay = click(customId);
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = changes();
    await run(replay, restart);
    expect(changes()).toBe(before);
    expect(restart.rng).not.toHaveBeenCalled();
    expect(balance()).toBe(70);
    expect(readStat(ctx, 'owner', 'splices_done')).toBe(2);
    const fields = (r: typeof first) => (r.replies[0] as { embeds: Array<{toJSON(): {fields?: unknown}}> }).embeds[0].toJSON().fields;
    expect(fields(replay)).toEqual(fields(first));
    expect(JSON.stringify(replay.replies)).toContain('No additional charge');
  });

  it('recovers the paid result privately when Discord drops the card edit', async () => {
    const { preview, click, run, balance } = setup();
    const { customId } = await preview();
    const confirm = click(customId);
    Object.assign(confirm.asInteraction(), { update: async () => { throw new Error('synthetic failure'); } });
    await run(confirm);
    expect(confirm.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(JSON.stringify(confirm.replies)).toContain('Splice complete');
    await run(click(customId));
    expect(balance()).toBe(85);
  });

  it('rejects retired public cards, wrong owners and altered terms without a charge', async () => {
    const { ctx, id, preview, click, run, balance } = setup();
    const { customId } = await preview();
    const old = 'splice:confirm:' + id + ':0';
    for (const i of [click(old), click(customId, 'a', 'owner', false), click(customId, 'b', 'other')]) {
      await run(i);
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
      expect(JSON.stringify(i.replies)).not.toContain('Hardy');
    }
    ctx.db.update(schema.dinos).set({ traits: ['prolific'] }).run();
    const stale = click(customId);
    await run(stale);
    expect(replyText(stale.replies[0])).toContain('/splice');
    expect(balance()).toBe(100);
    expect(readStat(ctx, 'owner', 'splices_done')).toBe(0);
  });

  it('rolls back the charge, trait, bank and credit when saving the result fails', async () => {
    const { ctx, preview, click, run, balance, animal } = setup();
    const { customId } = await preview();
    const before = animal();
    const wallet = () => ctx.db.select().from(schema.users).get();
    const saved = wallet();
    ctx.db.$client.exec(`CREATE TRIGGER fail_result BEFORE UPDATE OF splice_result ON tx_log
      BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`);
    await run(click(customId));
    expect(wallet()).toEqual(saved);
    expect(animal()).toEqual(before);
    expect(ctx.db.select().from(schema.txLog).all()).toHaveLength(1);
    expect(readStat(ctx, 'owner', 'splices_done')).toBe(0);
    ctx.db.$client.exec('DROP TRIGGER fail_result');
    await run(click(customId));
    expect(balance()).toBe(85);
    expect(readStat(ctx, 'owner', 'splices_done')).toBe(1);
  });

  it('keeps the original result with the payer after transfer and refund', async () => {
    const { ctx, preview, click, run, balance, animal } = setup();
    const { customId } = await preview();
    await run(click(customId));
    const charge = ctx.db.select().from(schema.txLog).all().find(r => r.spliceResult)!;
    adminReverse(ctx, 'owner', charge.id);
    getOrCreateUser(ctx, 'new', 'Park');
    ctx.db.update(schema.dinos).set({ userId: 'new' }).run();
    const other = click(customId, 'preview-1', 'new');
    await run(other);
    expect(JSON.stringify(other.replies)).not.toContain('Hardy');
    expect(other.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    const replay = click(customId);
    await run(replay);
    expect(JSON.stringify(replay.replies)).toContain('Hardy');
    expect(JSON.stringify(replay.replies)).toContain('No additional charge');
    expect(balance()).toBe(100);
    expect(animal().userId).toBe('new');
    expect(readStat(ctx, 'owner', 'splices_done')).toBe(1);
  });

  it('rejects an unpaid card after a reset even if the same dinosaur ID is reused', async () => {
    const { ctx, id, preview, click, run, balance } = setup();
    const { customId } = await preview();
    adminReset(ctx, 'owner');
    ctx.economy.apply('owner', { shards: 100 }, 'seed', ctx.now());
    ctx.db.insert(schema.dinos).values({ id, userId: 'owner', speciesId: 'triceratops',
      lastFedAt: 0, hatchedAt: 0, traits: ['hardy'] }).run();
    await run(click(customId));
    expect(balance()).toBe(100);
    expect(readStat(ctx, 'owner', 'splices_done')).toBe(0);
  });

  it.each([true, false])('waits for the issued quest day to splice with Daily enabled = %s', async enabled => {
    const { ctx, preview, click, run, balance } = setup();
    ctx.setNow(86_400_000);
    const { customId } = await preview();
    ctx.setNow(86_399_999);
    ctx.config.modules.daily = enabled;
    const early = click(customId);
    await routeInteraction(ctx, testRegistry, early.asInteraction(), enabled ? dailyRouterHooks : undefined);
    expect(replyText(early.replies[0])).toContain('clock');
    expect(balance()).toBe(100);
    ctx.setNow(86_400_000);
    ctx.config.modules.daily = true;
    await run(click(customId));
    expect(balance()).toBe(85);
  });

  it.each(['reset', 'delete'])('does not disclose or spend an earlier receipt after %s', async action => {
    const { ctx, preview, click, run, balance } = setup();
    const { customId } = await preview();
    await run(click(customId));
    expect(balance()).toBe(85);
    if (action === 'reset') adminReset(ctx, 'owner');
    else resolveDeletion(ctx, 'owner', beginDeletion(ctx, 'owner')!, true);
    const replay = click(customId);
    await run(replay);
    expect(JSON.stringify(replay.replies)).not.toContain('Hardy');
    expect(balance()).toBe(action === 'reset' ? 0 : undefined);
    expect(ctx.db.select().from(schema.txLog).all().every(row => !row.spliceResult)).toBe(true);
  });
});
