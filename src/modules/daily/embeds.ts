import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import type { AttachmentBuilder } from 'discord.js';
import { eq } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import { assetImage, attach } from '../../core/images.js';
import { emojiTag } from '../../core/emojis.js';
import { paginate, pageRow } from '../../core/paginate.js';
import { FOODS, type FoodId } from '../../data/foods.js';
import { nextChestAt } from '../../data/quests.js';
import { ACHIEVEMENTS, TIER_NAMES } from '../../data/achievements.js';
import { parkControlKey } from '../park/control-key.js';
import { dailyBoardQuests, questClaimId, achievementClaimId, achievementsView, claimAchievements, type ClaimResult, type TrackView } from './service.js';

export interface Payload { embeds: EmbedBuilder[]; components?: ActionRowBuilder<ButtonBuilder>[]; files?: AttachmentBuilder[] }

export function bar(cur: number, target: number): string {
  const filled = Math.max(0, Math.min(5, Math.floor((cur / target) * 5)));
  return '▰'.repeat(filled) + '▱'.repeat(5 - filled);
}

// Bronze/silver/gold/platinum, index-aligned with `def.tiers[i]` — 0-based
// throughout the module (achievementsView, claimAchievements, TIER_NAMES).
const TIER_GLYPHS = ['🥉', '🥈', '🥇', '🏆'];

function tierGlyphs(claimedTiers: Set<number>): string {
  return TIER_GLYPHS.filter((_, tier) => claimedTiers.has(tier)).join('');
}

// The bar and fraction show progress toward the next tier the player hasn't
// crossed yet — independent of claim status, so a crossed-but-unclaimed tier still
// reads as "MAXED"/full rather than looking stuck behind a lower threshold. The medal
// glyphs are the separate, permanent record of what's actually been claimed.
function trackLine(v: TrackView): string {
  const glyphs = tierGlyphs(v.claimedTiers);
  const nextTier = v.def.tiers.findIndex((threshold, tier) => v.tierProgress[tier] < threshold);
  if (nextTier === -1) return `${glyphs} MAXED`.trim();
  const nextThreshold = v.def.tiers[nextTier];
  const progress = v.tierProgress[nextTier];
  const hint = v.def.id === 'lots_built' && nextTier === 3 ? ` · Fill ${nextThreshold} lots or complete ${nextThreshold} paid builds` : '';
  return `${glyphs} ${bar(progress, nextThreshold)} ${progress}/${nextThreshold}${hint}`.trim();
}

export function hubPayload(ctx: Ctx, userId: string, { quests, protectedStreak } = { quests: dailyBoardQuests(ctx, userId), protectedStreak: false }): Payload {
  const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get()!;
  const park = parkControlKey(ctx, userId);
  const lines = quests.map(v => {
    if (v.complete || v.row.claimedAt !== null) return `✅ ${v.def.description}`;
    if (v.paused) return `⏸️ Paused · ${v.def.description} ${v.progress}/${v.row.target}`;
    return `${emojiTag('dw_quest')} ${v.def.description} ${bar(v.progress, v.row.target)} ${v.progress}/${v.row.target}`;
  });
  if (quests.some(v => v.paused)) lines.push('Paused quests keep their progress until UTC midnight.');
  if (quests.length && protectedStreak) lines.push('Your streak is protected today.');
  const nextChest = nextChestAt(user.questChestDays);
  const embed = new EmbedBuilder().setColor(0xf1c40f)
    .setTitle('📅 Daily Quests')
    .setDescription(lines.length ? lines.join('\n') : protectedStreak
      ? 'No quests today. Your streak is protected. Check back at UTC midnight.'
      : 'No quests today. Check back at UTC midnight.')
    .addFields({
      name: `${emojiTag('dw_streak')} Streak: ${user.questStreak} day${user.questStreak === 1 ? '' : 's'}`,
      value: `Next chest at ${nextChest} paid quest days.`,
    });
  const payload: Payload = {
    embeds: [embed],
    components: park && quests.some(v => !v.paused && v.row.claimedAt === null) ? [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(questClaimId(userId, park, quests, true)).setLabel('Claim').setStyle(ButtonStyle.Success),
    )] : [],
  };
  // userId seeds the banner too: a banner has no object to key on, so it keys on who is
  // looking and each player gets one stable Daily Quests card. claimPayload below takes
  // the same seed for the same surface, so the hub and its claim reply agree.
  attach(embed, payload, 'image', assetImage('banners', 'daily', userId));
  return payload;
}

export function claimPayload(result: ClaimResult, userId: string): Payload {
  const lines = result.claimed.map((v) => `✅ ${v.def.description}`);
  const rewardParts: string[] = [];
  if (result.rewards.cash) rewardParts.push(`${emojiTag('dw_cash')} ${result.rewards.cash.toLocaleString('en-US')} cash`);
  if (result.rewards.shards) rewardParts.push(`${emojiTag('dw_shard')} ${result.rewards.shards.toLocaleString('en-US')} shards`);
  for (const [id, qty] of Object.entries(result.rewards.foods) as [FoodId, number][]) {
    rewardParts.push(`${FOODS[id].fallback} ${FOODS[id].name} ×${qty}`);
  }
  const embed = new EmbedBuilder().setColor(0xf1c40f)
    .setTitle('📅 Quests claimed')
    .setDescription(lines.join('\n'))
    .addFields({ name: 'Rewards', value: rewardParts.join(', ') })
    .setFooter({ text: `Best streak: ${result.bestStreak} · Chest progress: ${result.claimDays}/${nextChestAt(result.claimDays)} paid quest days.` });
  if (result.chest) {
    const chestParts: string[] = [];
    if (result.chest.cash) chestParts.push(`${result.chest.cash.toLocaleString('en-US')} cash`);
    if (result.chest.shards) chestParts.push(`${result.chest.shards.toLocaleString('en-US')} shards`);
    if (result.chest.eggRarity) chestParts.push(`a ${result.chest.eggRarity} egg`);
    embed.addFields({
      name: 'Chest!',
      value: `${emojiTag('dw_chest')} ${result.chest.claimDays}-day chest: ${chestParts.join(', ')}`,
    });
  }
  const payload: Payload = { embeds: [embed] };
  attach(embed, payload, 'image', assetImage('banners', 'daily', userId));
  return payload;
}

// Follows the /dino list pagination idiom exactly (src/modules/park/index.ts,
// dinoListPayload): the payload builder calls the read service itself, paginate()
// clamps the page, and the page row only renders once there's more than one page.
export function achievementsPayload(ctx: Ctx, userId: string, page: number): Payload {
  const park = parkControlKey(ctx, userId);
  const all = achievementsView(ctx, userId);
  const { items, page: p, pages } = paginate(all, page);
  const embed = new EmbedBuilder().setColor(0xf1c40f)
    .setTitle('🏆 Achievements')
    .addFields(items.map((v) => ({ name: v.def.name, value: trackLine(v) })))
    .setFooter({ text: `Page ${p}/${pages}` });
  const payload: Payload = {
    embeds: [embed],
    components: !park ? [] : [
      ...(pages > 1 ? [pageRow('ach', 'browse', `${userId}:${park}`, p, pages)] : []),
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(achievementClaimId(userId, park)).setLabel('Claim all').setStyle(ButtonStyle.Success),
      ),
    ],
  };
  attach(embed, payload, 'image', assetImage('banners', 'achievements'));
  return payload;
}

export function claimAllPayload(result: NonNullable<ReturnType<typeof claimAchievements>>): Payload {
  const lines = result.claimed.map((c) => {
    const def = ACHIEVEMENTS.find((a) => a.id === c.trackId)!;
    return `✅ ${def.name} — ${TIER_NAMES[c.tier]}`;
  });
  const rewardParts: string[] = [];
  if (result.cash) rewardParts.push(`${emojiTag('dw_cash')} ${result.cash.toLocaleString('en-US')} cash`);
  if (result.shards) rewardParts.push(`${emojiTag('dw_shard')} ${result.shards.toLocaleString('en-US')} shards`);
  const embed = new EmbedBuilder().setColor(0xf1c40f)
    .setTitle('🏆 Achievements claimed')
    .setDescription(lines.join('\n'))
    .addFields({ name: 'Rewards', value: rewardParts.join(', ') });
  const payload: Payload = { embeds: [embed] };
  attach(embed, payload, 'image', assetImage('banners', 'achievements'));
  return payload;
}
