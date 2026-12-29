// Exercise private cards with the fixture clock. No Discord client or live config here.
import type { Ctx } from '../src/core/context.js';
import { ALL_MODULES } from '../src/core/module-list.js';
import { track } from '../src/core/stats.js';
import { dailyModule } from '../src/modules/daily/index.js';
import { questProgress, rollDailyQuests } from '../src/modules/daily/service.js';
import { dashboardCollectId, parkControlKey } from '../src/modules/park/control-key.js';
import { fakeButton, fakeCommand, testRegistry } from '../tests/harness.js';

async function privateClick(ctx: Ctx, user: string, customId: string, title: string) {
  const button = fakeButton({ customId, user, ephemeral: true, createdTimestamp: ctx.now() });
  const handler = testRegistry.findComponent(customId);
  const i = button.asInteraction();
  if (!handler || !i.isButton()) throw new Error(`Missing button handler for ${title}`);
  await handler.execute(ctx, i);
  const receipt = button.replies[0] as { embeds?: { data?: { title?: string } }[] } | undefined;
  if (!receipt?.embeds?.[0]?.data?.title?.endsWith(title)) throw new Error(`Missing gallery result for ${title}`);
  return button;
}

export async function galleryDaily(fixture: Ctx, user: string) {
  // Match the gallery registry without changing the other cases' module settings.
  const modules = Object.fromEntries(ALL_MODULES.map(m => [m.name, true]));
  const ctx = { ...fixture, config: { ...fixture.config, modules } };
  rollDailyQuests(ctx, user);
  const first = questProgress(ctx, user)[0];
  if (!first) throw new Error('Gallery park needs a playable quest');
  track(ctx, user, first.def.stat, first.row.target);
  const board = fakeCommand({ name: 'daily', user, createdTimestamp: ctx.now() });
  await dailyModule.commands.find(c => c.data.name === 'daily')!.execute(ctx, board.asChatInput());
  const card = board.replies[0] as { components?: { toJSON(): { components: { custom_id?: string }[] } }[] };
  const claimId = card.components?.[0]?.toJSON().components[0]?.custom_id;
  if (!claimId?.startsWith('daily:claim:')) throw new Error('Daily board did not issue a Claim button');
  return { board, claim: () => privateClick(ctx, user, claimId, 'Quests claimed') };
}

export function galleryCollect(ctx: Ctx, user: string) {
  const park = parkControlKey(ctx, user);
  if (!park) throw new Error('Missing gallery park');
  return privateClick(ctx, user, dashboardCollectId(user, park), 'Park income');
}

export async function galleryPrestige(ctx: Ctx, user: string) {
  const park = parkControlKey(ctx, user);
  if (!park) throw new Error('Missing gallery park');
  const result = await privateClick(ctx, user, `park:tab:${user}:prestige:${park}`, 'Prestige');
  const card = result.replies[0] as { embeds: { data: { fields?: { name: string }[] } }[] };
  if (!card.embeds[0].data.fields?.some(f => f.name.endsWith('Seasons'))) throw new Error('Missing season badge');
  return result;
}
