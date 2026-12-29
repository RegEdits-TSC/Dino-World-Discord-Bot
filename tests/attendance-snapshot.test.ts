import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDb, schema } from '../src/core/db/index.js';
import { routeInteraction } from '../src/core/router.js';
import { ATTENDANCE_MILESTONES } from '../src/data/attendance.js';
import { adminReset } from '../src/modules/admin/service.js';
import * as guests from '../src/modules/guests/service.js';
import { parkControlKey } from '../src/modules/park/control-key.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { fakeButton, fakeCommand, makeCtx, replyText, testRegistry } from './harness.js';

it.each(['view', 'claim'])('keeps /guests %s tied to the park that earned the displayed milestones during reset', async sub => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-guests-'));
  const path = join(dir, 'fixture.db');
  const user = 'keeper';
  const ctx = makeCtx({ db: createDb(path), nowMs: 1_700_000_000_000 });
  const other = makeCtx({ db: createDb(path), nowMs: ctx.now() + 1 });
  const reach = () => other.db.update(schema.users).set({ attendanceHighWater: 1800 }).run();
  const issue = async () => {
    const cmd = fakeCommand({ name: 'guests', sub, user, guild: 'g' });
    await routeInteraction(ctx, testRegistry, cmd.asInteraction());
    const card = JSON.parse(JSON.stringify(cmd.replies[0]));
    return card.components[0].components[0].custom_id as string;
  };
  const click = async (customId: string) => {
    const btn = fakeButton({ user, customId, ephemeral: true });
    await routeInteraction(ctx, testRegistry, btn.asInteraction());
    return replyText(btn.replies[0]);
  };
  const eligible = guests.claimableMilestones;
  const snapshot = vi.spyOn(guests, 'claimableMilestones');
  try {
    ctx.config.modules.guests = true;
    getOrCreateUser(ctx, user, 'Keeper');
    reach();
    const old = parkControlKey(ctx, user)!;
    snapshot.mockImplementationOnce((...args) => {
      const rewards = eligible(...args);
      // Another process resets the park between reading eligibility and building the buttons.
      adminReset(other, user);
      reach();
      return rewards;
    });
    const stale = await issue();
    expect(snapshot).toHaveBeenCalledOnce();
    expect(parkControlKey(ctx, user)).not.toBe(old);
    const cash = () => ctx.db.select().from(schema.users).get()!.cash;
    const before = cash();
    const outcome = await click(stale);
    expect(cash()).toBe(before);
    expect(outcome).toContain('/guests claim');
    expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(0);
    expect(stale).toBe(guests.milestoneClaimId(user, old, ATTENDANCE_MILESTONES[0]));
    const current = await issue();
    await click(current);
    expect(cash()).toBe(before + 250_000);
    expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(1);
    expect(await click(current)).toContain('/guests claim');
    expect(cash()).toBe(before + 250_000);
    expect(ctx.db.select().from(schema.attendanceClaims).all()).toHaveLength(1);
  } finally {
    snapshot.mockRestore();
    other.db.$client.close();
    ctx.db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
