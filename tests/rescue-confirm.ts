import { MessageFlags } from 'discord.js';
import { expect } from 'vitest';
import type { Ctx } from '../src/core/context.js';
import { routeInteraction } from '../src/core/router.js';
import { fakeButton, testRegistry } from './harness.js';

export async function confirmRescue(ctx: Ctx, user: string, preview: unknown) {
  expect(preview).toMatchObject({ flags: MessageFlags.Ephemeral });
  const card = JSON.parse(JSON.stringify(preview));
  const ids = card.components[0].components.map((c: { custom_id: string }) => c.custom_id);
  expect(ids).toEqual([expect.stringMatching(/^rescuelist:.*:confirm$/), expect.stringMatching(/^rescuelist:.*:cancel$/)]);
  const click = fakeButton({ customId: ids[0], componentIds: ids, user, ephemeral: true });
  await routeInteraction(ctx, testRegistry, click.asInteraction());
  return click.replies[0];
}
