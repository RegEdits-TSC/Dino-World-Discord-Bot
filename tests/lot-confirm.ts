import { MessageFlags } from 'discord.js';
import { expect } from 'vitest';
import type { Ctx } from '../src/core/context.js';
import { routeInteraction } from '../src/core/router.js';
import { fakeButton, testRegistry } from './harness.js';

// Click the actual confirmation Discord received, including its message provenance.
export async function confirmLot(ctx: Ctx, user: string, payload: unknown, choice = 0) {
  expect(payload).toMatchObject({ flags: MessageFlags.Ephemeral });
  const card = JSON.parse(JSON.stringify(payload));
  const ids = card.components[0].components.map((c: { custom_id: string }) => c.custom_id);
  expect(ids[choice]).toMatch(/^park:(construct|upgyes|buildno|upgno):/);
  const click = fakeButton({ customId: ids[choice], componentIds: ids, user });
  await routeInteraction(ctx, testRegistry, click.asInteraction());
  return click;
}
