import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { eq } from 'drizzle-orm';
import { fakeButton, fakeCommand, makeCtx, testRegistry, type FakeInteraction } from './harness.js';
import { createDb, schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import * as renderer from '../src/core/render/client.js';
import * as snapshots from '../src/modules/park/snapshot.js';
import * as hubService from '../src/modules/hub/service.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { hubView } from '../src/modules/hub/service.js';
import { adminReset } from '../src/modules/admin/service.js';
import { beginDeletion, resolveDeletion } from '../src/modules/account/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import * as parkService from '../src/modules/park/service.js';
import { getOrCreateUser } from '../src/modules/park/service.js';

const owner = 'keeper';
const guild = 'g';
const start = 1_700_000_000_000;
let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => {
  ctx = makeCtx({ nowMs: start });
  Object.assign(ctx.config.modules, { park: true, hub: true, daily: true });
  vi.spyOn(renderer, 'renderPark').mockResolvedValue(Buffer.from([1, 2, 3]));
  getOrCreateUser(ctx, owner, 'Keeper');
  pending(100);
  ctx.setNow(start + 1);
});
afterEach(() => {
  vi.restoreAllMocks();
  ctx.db.$client.close();
});

function pending(amount: number) {
  ctx.db.update(schema.users).set({ pendingParkCash: amount }).where(eq(schema.users.discordId, owner)).run();
}
const park = () => ctx.db.select().from(schema.users).where(eq(schema.users.discordId, owner)).get();
const ledger = () => ctx.db.select().from(schema.txLog).where(eq(schema.txLog.reason, 'collect')).all();
const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
const click = (customId: string, user = owner, ephemeral = true) =>
  fakeButton({ user, guild, customId, ephemeral, createdTimestamp: ctx.now() });
async function run(i: FakeInteraction) {
  await routeInteraction(ctx, testRegistry, i.asInteraction(), dailyRouterHooks);
  return i;
}
async function open(source: 'park' | 'tab' | 'hub') {
  const who = { user: owner, guild, createdTimestamp: ctx.now() };
  const i = await run(source === 'tab' ? click(`park:tab:${owner}:park:${parkControlKey(ctx, owner)}`)
    : source === 'hub' ? fakeCommand({ ...who, name: 'hub' })
      : fakeCommand({ ...who, name: 'park', sub: 'view' }));
  type Row = { toJSON(): { components: Array<{ custom_id?: string; label?: string }> } };
  const rows = (i.replies[0] as { components: Row[] }).components;
  const button = rows.flatMap(row => row.toJSON().components).find(b => b.custom_id?.startsWith('park:collect:'));
  expect(button?.custom_id).toBeDefined();
  return button!.custom_id!;
}

describe('private dashboard income', () => {
  it('rolls back a first dashboard including starter inventory when the season cannot initialize', async () => {
    const user = 'new-keeper';
    ctx.db.$client.exec("CREATE TRIGGER fail_season BEFORE INSERT ON season_progress BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    const i = await run(fakeCommand({ name: 'park', sub: 'view', user, guild, createdTimestamp: ctx.now() }));
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, user)).get()).toBeUndefined();
    expect(ctx.db.select().from(schema.foodInventory).where(eq(schema.foodInventory.userId, user)).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, user)).all()).toHaveLength(0);
    expect(i.replies[0]).not.toHaveProperty('components');
  });

  it('skips all writes and hooks for a malformed Park tab, even before message validation', async () => {
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    const customId = `park:tab:${owner}:park:extra`;
    const before = changes();
    for (const componentIds of [[], [customId]]) {
      const b = fakeButton({ user: owner, guild, customId, componentIds, ephemeral: true, createdTimestamp: ctx.now() });
      await routeInteraction(ctx, testRegistry, b.asInteraction(), hooks);
      expect(changes()).toBe(before);
      if (!componentIds.length) expect(b.replies).toHaveLength(0);
      else expect(b.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') });
      expect(hooks.preDispatch).not.toHaveBeenCalled();
      expect(hooks.postDispatch).not.toHaveBeenCalled();
    }
  });

  it.each(['hub', 'park'] as const)('uses the park accepted inside the %s handler when reset precedes acceptance', async name => {
    const next = Date.UTC(2023, 10, 15);
    ctx.setNow(next - 1);
    const command = testRegistry.findCommand(name)!;
    const execute = command.execute;
    let afterReset: unknown;
    vi.spyOn(command, 'execute').mockImplementationOnce((...args) => {
      adminReset(ctx, owner);
      afterReset = changes();
      return execute(...args);
    });
    vi.mocked(renderer.renderPark).mockImplementationOnce(async () => {
      ctx.setNow(next);
      return Buffer.from([1, 2, 3]);
    });
    const i = await run(fakeCommand({ name, user: owner, guild, sub: name === 'park' ? 'view' : undefined, createdTimestamp: ctx.now() }));
    expect(afterReset).toBeDefined();
    const q = schema.dailyQuests;
    const days = ctx.db.select().from(q).where(eq(q.userId, owner)).all().map(row => row.dayKey);
    if (name === 'hub') {
      expect(i.replies[0]).toMatchObject({ content: expect.stringContaining('expired') });
      expect(changes()).toBe(afterReset);
      expect(days).toHaveLength(0);
    } else {
      expect(i.replies[0]).toMatchObject({ components: expect.any(Array) });
      expect(days).toContain('2023-11-15');
    }
  });

  it('refreshes a first dashboard that stays in the same park across UTC midnight', async () => {
    const user = 'midnight';
    const next = Date.UTC(2023, 10, 15);
    ctx.setNow(next - 1);
    vi.mocked(renderer.renderPark).mockImplementationOnce(async () => {
      ctx.setNow(next);
      return Buffer.from([1, 2, 3]);
    });
    await run(fakeCommand({ user, guild, name: 'park', sub: 'view', createdTimestamp: ctx.now() }));
    const q = schema.dailyQuests;
    const days = ctx.db.select().from(q).where(eq(q.userId, user)).all().map(row => row.dayKey);
    expect(days).toContain('2023-11-15');
  });

  it('expires a Hub visit reset between acceptance and capture, before any replacement writes', async () => {
    const verify = parkService.verifyHubOpening;
    let afterReset: unknown;
    vi.spyOn(parkService, 'verifyHubOpening').mockImplementationOnce((...args) => {
      expect(ctx.db.$client.inTransaction).toBe(false);
      adminReset(ctx, owner);
      pending(325);
      afterReset = changes();
      verify(...args);
    });
    const i = await run(fakeCommand({ user: owner, guild, name: 'hub', createdTimestamp: ctx.now() }));
    expect(afterReset).toBeDefined();
    expect(i.replies[0]).toMatchObject({ content: expect.stringContaining('expired') });
    expect(i.replies[0]).not.toHaveProperty('components');
    expect(changes()).toBe(afterReset);
    expect(park()!.pendingParkCash).toBe(325);
  });

  it.each([false, true])('opens a first dashboard without refreshing a replacement park (reset: %s)', async reset => {
    const user = 'new-keeper';
    const i = fakeCommand({ user, guild, name: 'park', sub: 'view', createdTimestamp: ctx.now() });
    const interaction = i.asInteraction() as ChatInputCommandInteraction;
    const defer = interaction.deferReply.bind(interaction);
    let afterReset: unknown;
    vi.spyOn(interaction, 'deferReply').mockImplementationOnce(async () => {
      if (reset) {
        adminReset(ctx, user);
        afterReset = changes();
      }
      return defer({ flags: MessageFlags.Ephemeral });
    });
    await run(i);
    const quests = ctx.db.select().from(schema.dailyQuests).where(eq(schema.dailyQuests.userId, user)).all();
    const season = ctx.db.select().from(schema.seasonProgress).where(eq(schema.seasonProgress.userId, user)).get();
    if (reset) {
      expect(i.replies[0]).toMatchObject({ content: expect.stringContaining('park changed') });
      expect(changes()).toBe(afterReset);
      expect(quests).toHaveLength(0);
      expect(season).toBeUndefined();
    } else {
      expect(i.replies[0]).toMatchObject({ embeds: expect.any(Array), components: expect.any(Array) });
      expect(quests.length).toBeGreaterThan(0);
      expect(season).toBeDefined();
    }
  });

  it.each(['park', 'tab'] as const)('captures %s grounds with the card and releases the writer before rendering', async source => {
    const capture = snapshots.buildParkSnapshot;
    let capturedUnderLock = false;
    let renderingUnderLock = true;
    let afterReset: unknown;
    vi.spyOn(snapshots, 'buildParkSnapshot').mockImplementationOnce((op, user, audience) => {
      capturedUnderLock = op.db.$client.inTransaction;
      return capture(op, user, audience);
    });
    vi.mocked(renderer.renderPark).mockImplementationOnce(async () => {
      renderingUnderLock = ctx.db.$client.inTransaction;
      adminReset(ctx, owner);
      pending(325);
      afterReset = changes();
      return Buffer.from([1, 2, 3]);
    });
    const id = await open(source);
    expect(capturedUnderLock).toBe(true);
    expect(renderingUnderLock).toBe(false);
    expect(changes()).toBe(afterReset);
    await run(click(id));
    expect(changes()).toBe(afterReset);
    expect(park()!.pendingParkCash).toBe(325);
  });

  it('reads the Hub amount and control from one snapshot without blocking a concurrent reset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-hub-collect-'));
    const path = join(dir, 'test.db');
    const reader = makeCtx({ db: createDb(path), nowMs: start });
    const writer = makeCtx({ db: createDb(path), nowMs: start });
    try {
      reader.config.modules.park = true;
      getOrCreateUser(reader, owner, 'Keeper');
      reader.db.update(schema.users).set({ pendingParkCash: 100 }).run();
      const row = () => hubView(reader, owner).find(r => r.id === 'income-pending')!;
      const previous = row();
      expect(previous.text).toContain('100');
      // Inject a real WAL commit between the key read and the income query.
      const now = reader.now;
      reader.now = () => {
        reader.now = now;
        adminReset(writer, owner);
        writer.db.update(schema.users).set({ pendingParkCash: 325 }).run();
        return now();
      };
      const during = row();
      const next = row();
      expect(next.text).toContain('325');
      expect(next.control!.customId).not.toBe(previous.control!.customId);
      expect(during).toEqual(previous);

      // The routed visit must also let a WAL writer commit during the signal
      // queries. The old snapshot remains consistent and its controls expire.
      reader.setNow(start + 10);
      writer.db.$client.pragma('busy_timeout = 0');
      let committed = false;
      const read = hubService.hubView;
      vi.spyOn(hubService, 'hubView').mockImplementationOnce((...args) => {
        adminReset(writer, owner);
        writer.db.update(schema.users).set({ pendingParkCash: 425 }).run();
        committed = true;
        return read(...args);
      });
      const refresh = `hub:refresh:${owner}:${parkControlKey(reader, owner)}`;
      const visit = fakeCommand({ name: 'hub', user: owner, guild, createdTimestamp: reader.now() });
      await routeInteraction(reader, testRegistry, visit.asInteraction(), dailyRouterHooks);
      expect(committed).toBe(true);
      expect(JSON.stringify(visit.replies[0])).toContain(next.control!.customId);
      expect(JSON.stringify(visit.replies[0])).toContain(refresh);
      reader.setNow(start + 20);
      const stale = fakeButton({ customId: refresh, user: owner, guild, ephemeral: true, createdTimestamp: reader.now() });
      const before = reader.db.$client.prepare('SELECT total_changes()').pluck().get();
      await routeInteraction(reader, testRegistry, stale.asInteraction(), dailyRouterHooks);
      expect(stale.replyKinds).toEqual(['reply']);
      expect(stale.replies[0]).toMatchObject({ content: expect.stringContaining('/hub') });
      expect(reader.db.$client.prepare('SELECT total_changes()').pluck().get()).toBe(before);
      expect(row().text).toContain('425');
      expect(row().control!.customId).not.toBe(next.control!.customId);
    } finally {
      writer.db.$client.close();
      reader.db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses one control across the three surfaces, pays the live balance and leaves the original card intact', async () => {
    const id = await open('park');
    expect(await open('tab')).toBe(id);
    expect(await open('hub')).toBe(id);
    pending(225);
    const cash = park()!.cash;
    const paid = await run(click(id));
    expect(paid.deferOpts).toEqual([{ kind: 'reply', flags: MessageFlags.Ephemeral }]);
    expect(paid.replyKinds).toEqual(['editReply']);
    expect(park()!.cash).toBe(cash + 225);
    await run(click(id));
    expect(ledger()).toHaveLength(1);
    expect(park()!.cash).toBe(cash + 225);
  });

  it.each(['park', 'hub', 'tab'] as const)('expires %s after reset, deletion and immediate recreation', async source => {
    const id = await open(source);
    const assertExpired = async () => {
      const before = changes();
      const stale = await run(click(id));
      expect(stale.replies[0]).toMatchObject({ content: expect.stringContaining('/park view') });
      expect(changes()).toBe(before);
    };
    ctx.setNow(start + 10);
    adminReset(ctx, owner);
    pending(325);
    await assertExpired();
    expect(park()!.pendingParkCash).toBe(325);
    const afterReset = await open('park');
    expect(afterReset).not.toBe(id);
    adminReset(ctx, owner);
    pending(340);
    const repeated = changes();
    await run(click(afterReset));
    expect(changes()).toBe(repeated);
    expect(park()!.pendingParkCash).toBe(340);
    expect(resolveDeletion(ctx, owner, beginDeletion(ctx, owner)!, true)).toBe('deleted');
    await assertExpired();
    await run(click(afterReset));
    expect(park()).toBeUndefined();
    getOrCreateUser(ctx, owner, 'Replacement');
    pending(425);
    await assertExpired();
    const before = changes();
    await run(click(afterReset));
    expect(changes()).toBe(before);
    ctx.setNow(start + 20);
    const cash = park()!.cash;
    await run(click(await open('hub')));
    expect(park()!.cash).toBe(cash + 425);
  });

  it('refuses legacy, malformed, disabled, public, foreign and missing controls without writing', async () => {
    const id = await open('park');
    getOrCreateUser(ctx, 'other', 'Other');
    const disabled = click(id);
    Object.defineProperty(disabled.asInteraction(), 'component', { value: { disabled: true } });
    const missing = fakeButton({ user: owner, guild, customId: id, ephemeral: true, componentIds: [] });
    const before = changes();
    for (const i of [click('park:collect'), click(id + ':'), click(id + 'x'), click(id, 'other'),
      click(id, owner, false), disabled, missing]) {
      await run(i);
      expect(changes()).toBe(before);
    }
  });

  it('rechecks identity after Discord acknowledges the click', async () => {
    const i = click(await open('park'));
    const interaction = i.asInteraction() as ButtonInteraction;
    const defer = interaction.deferReply.bind(interaction);
    const before = changes();
    let during: unknown;
    vi.spyOn(interaction, 'deferReply').mockImplementationOnce(async () => {
      during = changes();
      adminReset(ctx, owner);
      pending(325);
      return defer({ flags: MessageFlags.Ephemeral });
    });
    await run(i);
    expect(during).toBe(before);
    expect(i.replies[0]).toMatchObject({ content: expect.stringContaining('expired') });
    expect(park()!.pendingParkCash).toBe(325);
    expect(ledger()).toHaveLength(0);
  });

  it('skips post-dispatch progress if the park changes while the receipt is sent', async () => {
    const i = click(await open('hub'));
    const interaction = i.asInteraction() as ButtonInteraction;
    const edit = interaction.editReply.bind(interaction);
    let after: unknown;
    vi.spyOn(interaction, 'editReply').mockImplementationOnce(async payload => {
      const result = await edit(payload);
      adminReset(ctx, owner);
      after = changes();
      return result;
    });
    await run(i);
    expect(changes()).toBe(after);
    expect(ctx.db.select().from(schema.dailyQuests).all()).toHaveLength(0);
  });

  it('rolls back on a ledger failure and preserves a successful credit if the receipt fails', async () => {
    const id = await open('hub');
    const original = park()!;
    ctx.setNow(ctx.now() + 86_400_000);
    ctx.db.$client.exec("CREATE TRIGGER fail_collect BEFORE INSERT ON tx_log BEGIN SELECT RAISE(ABORT,'fixture'); END;");
    await run(click(id));
    expect(park()).toEqual(original);
    expect(ledger()).toHaveLength(0);
    ctx.db.$client.exec('DROP TRIGGER fail_collect');
    const paid = click(id);
    vi.spyOn(paid.asInteraction() as ButtonInteraction, 'editReply').mockRejectedValueOnce(new Error('fixture'));
    await run(paid);
    expect(paid.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('/park view') });
    await run(click(id));
    expect(park()!.cash).toBe(original.cash + 100);
    expect(ledger()).toHaveLength(1);
  });
});
