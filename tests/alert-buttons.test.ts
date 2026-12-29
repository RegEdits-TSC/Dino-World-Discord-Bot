import { alertAccountKey } from '../src/modules/park/alert-record.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import type { ButtonInteraction } from 'discord.js';
import { makeCtx, fakeButton, testRegistry } from './harness.js';
import { routeInteraction } from '../src/core/router.js';
import { schema } from '../src/core/db/index.js';
import { parkModule } from '../src/modules/park/index.js';
import { expeditionsModule } from '../src/modules/expeditions/index.js';
import { startExpedition, claimExpedition } from '../src/modules/expeditions/service.js';

const alertComp = () => parkModule.components.find((c) => c.prefix === 'alert')!;
const expComp = () => expeditionsModule.components.find((c) => c.prefix === 'exp')!;
const seed = (ctx: ReturnType<typeof makeCtx>) =>
  ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();

describe('alert buttons', () => {
  it('is registered AFTER the park prefix so components[0] stays park', () => {
    expect(parkModule.components[0].prefix).toBe('park');
    expect(parkModule.components.map((c) => c.prefix)).toContain('alert');
  });

  it('rejects a bystander with an ephemeral reply and changes nothing', async () => {
    const ctx = makeCtx(); seed(ctx);
    const b = fakeButton({ customId: 'alert:mute:u1', user: 'someone_else' });
    await alertComp().execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    expect(JSON.stringify(b.replies[0])).toContain('not your park');
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!.alertsEnabled).toBe(true);
  });

  it('mute sets the flag off and updates the alert in place', async () => {
    const ctx = makeCtx(); seed(ctx);
    const b = fakeButton({ customId: `alert:silence:u1:${parkControlKey(ctx, 'u1')}:${alertAccountKey('u1', null)}`, user: 'u1' });
    await alertComp().execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    expect(ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!.alertsEnabled).toBe(false);
    const p = b.replies[0] as { components?: unknown[]; attachments?: unknown[] };
    expect(p.components).toEqual([]);                 // buttons are consumed
    expect(p.attachments).toEqual([]);                // the alert carried a banner file
  });

  it('collect on an empty park reports nothing to collect rather than throwing', async () => {
    const ctx = makeCtx(); seed(ctx);
    const b = fakeButton({ customId: `alert:bank:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await alertComp().execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    expect(JSON.stringify(b.replies[0]).toLowerCase()).toContain('nothing to collect');
    const p = b.replies[0] as { attachments?: unknown[] };
    expect(p.attachments).toEqual([]);                 // the alert carried a banner file
  });

  it('feed all with no food reports it instead of throwing', async () => {
    const ctx = makeCtx(); seed(ctx);
    const lot = ctx.db.insert(schema.lots)
      .values({ userId: 'u1', type: 'paddock', kind: 'herbivore_paddock', name: 'p' }).returning().get();
    ctx.db.insert(schema.dinos).values({
      userId: 'u1', lotId: lot.id, speciesId: 'triceratops', hunger: 10, lastFedAt: 0, hatchedAt: 0,
    }).run();
    const b = fakeButton({ customId: `alert:feedall:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await alertComp().execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    expect(JSON.stringify(b.replies[0]).toLowerCase()).toMatch(/food|fed 0|nothing/);
    const p = b.replies[0] as { attachments?: unknown[] };
    expect(p.attachments).toEqual([]);                 // the alert carried a banner file
  });

  it('an unknown action defers before the owner check, even with a mismatched uid', async () => {
    // Seven of the ten live prefixes have no fallback; an unhandled click shows the user
    // "This interaction failed". daily/ach are the precedent: deferUpdate, before the
    // owner check, so a stale customId from an older deploy is silently absorbed.
    //
    // uid deliberately does NOT match the clicker here: with a matching uid the owner
    // check falls through regardless of guard order, so that shape can't distinguish
    // "unknown-action check first" from "owner check first". A mismatched uid can —
    // the correct order defers silently; a swapped order would hit the owner check
    // first and reply with the ephemeral "not your park" message instead.
    const ctx = makeCtx(); seed(ctx);
    const b = fakeButton({ customId: 'alert:whatever:someone_else', user: 'u1' });
    await alertComp().execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    expect(b.deferOpts.length).toBe(1);
    expect(b.replies).toHaveLength(0);
  });

  it('a truncated customId with no uid segment also defers rather than erroring', async () => {
    // The more realistic stale-deploy case: an older customId shape with fewer
    // segments, so `uid` is `undefined` — still must not match the clicker's id,
    // and must still resolve through the unknown-action branch first.
    const ctx = makeCtx(); seed(ctx);
    const b = fakeButton({ customId: 'alert:whatever', user: 'u1' });
    await alertComp().execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    expect(b.deferOpts.length).toBe(1);
    expect(b.replies).toHaveLength(0);
  });

  it('the hub:open button minted on the alert DM replies rather than updating', async () => {
    // The alert DM mints hub:open:<uid>:<park> as a raw string (park does not import the hub
    // module), so this dispatches through the REAL router against testRegistry, exactly
    // like a click on the DM itself would, rather than through alertComp() which owns
    // only the 'alert' prefix.
    const ctx = makeCtx(); seed(ctx);
    const b = fakeButton({ customId: `hub:open:u1:${parkControlKey(ctx, 'u1')}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, b.asInteraction());
    expect(b.replies, 'hub:open answered nothing').toHaveLength(1);
    expect(b.replies[0]).toMatchObject({ embeds: expect.any(Array) });
    // An alert DM is a message the player may still need — an i.update() there would
    // destroy the alert itself. replyKinds is the accessor that discriminates reply from
    // update (all four ack methods push into the same `replies` array).
    expect(b.replyKinds, 'hub:open updated the alert DM instead of replying').toEqual(['reply']);
  });

  it('exp:claim rejects a bystander', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const comp = expeditionsModule.components.find((c) => c.prefix === 'exp')!;
    const b = fakeButton({ customId: 'exp:claim:u1:1', user: 'nope' });
    await comp.execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    expect(JSON.stringify(b.replies[0])).toContain('not your');
  });

  it('exp:claim succeeds for the owner and updates the message with the loot', async () => {
    const ctx = makeCtx(); seed(ctx);
    const dig = startExpedition(ctx, 'u1', 'coastal_dig', null);
    ctx.setNow(ctx.now() + 15 * 60_000);   // coastal_dig's duration — now returned
    const b = fakeButton({ customId: `exp:claim:u1:${dig.id}`, user: 'u1' });
    await expComp().execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    expect(JSON.stringify(b.replies[0])).toContain('Coastal Dig');
    expect(JSON.stringify(b.replies[0])).toContain('claimed');
    expect(ctx.db.select().from(schema.eggs).where(eq(schema.eggs.userId, 'u1')).all()).toHaveLength(1);
  });

  it('rejects an anchored claim while its dig is still out', async () => {
    const ctx = makeCtx(); seed(ctx);
    const dig = startExpedition(ctx, 'u1', 'coastal_dig', null);
    const b = fakeButton({ customId: `exp:claim:u1:${dig.id}`, user: 'u1' });
    await expComp().execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    expect(JSON.stringify(b.replies[0])).toContain('not returned yet');
    expect(ctx.db.select().from(schema.eggs).where(eq(schema.eggs.userId, 'u1')).all()).toHaveLength(0);
  });

  it('an earlier claim card leaves the replacement expedition and its rewards untouched', async () => {
    const ctx = makeCtx(); seed(ctx);
    const first = startExpedition(ctx, 'u1', 'coastal_dig', null);
    ctx.setNow(first.returnsAt);
    claimExpedition(ctx, 'u1');
    const next = startExpedition(ctx, 'u1', 'coastal_dig', null);
    ctx.setNow(next.returnsAt);

    const progress = () => ({
      wallet: ctx.db.select().from(schema.users).get()!.cash,
      ledger: ctx.db.select().from(schema.txLog).all(),
      stats: ctx.db.select().from(schema.userStats).all(),
      eggs: ctx.db.select().from(schema.eggs).all(),
      food: ctx.db.select().from(schema.foodInventory).all(),
      dig: ctx.db.select().from(schema.expeditions).where(eq(schema.expeditions.id, next.id)).get(),
    });
    const before = progress();
    for (const id of ['exp:claim:u1', `exp:claim:u1:${first.id}`, 'exp:claim:u1:bad', `exp:claim:u1:${next.id}:extra`]) {
      const button = fakeButton({ customId: id, user: 'u1' });
      await routeInteraction(ctx, testRegistry, button.asInteraction());
      expect(progress()).toEqual(before);
      expect(button.replyKinds).toEqual(['reply']);
      expect(JSON.stringify(button.replies[0])).toContain('/expedition');
    }
    const fresh = fakeButton({ customId: `exp:claim:u1:${next.id}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, fresh.asInteraction());
    expect(fresh.replyKinds).toEqual(['update']);
    expect(progress().eggs).toHaveLength(before.eggs.length + 1);
    const paid = progress();
    const repeated = fakeButton({ customId: `exp:claim:u1:${next.id}`, user: 'u1' });
    await routeInteraction(ctx, testRegistry, repeated.asInteraction());
    expect(progress()).toEqual(paid);
  });

  it('exp defers before the owner check on an unknown action, even with a mismatched uid', async () => {
    // Same shape as the alert-prefix ordering test above (Task 9's precedent): a
    // matching uid can't distinguish "unknown-action first" from "owner check first",
    // so the uid here deliberately does NOT match the clicker.
    const ctx = makeCtx(); seed(ctx);
    const b = fakeButton({ customId: 'exp:whatever:someone_else', user: 'u1' });
    await expComp().execute(ctx, b.asInteraction() as unknown as ButtonInteraction);
    expect(b.deferOpts.length).toBe(1);
    expect(b.replies).toHaveLength(0);
  });
});
