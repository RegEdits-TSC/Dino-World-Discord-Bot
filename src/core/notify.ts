import { and, eq, isNull } from 'drizzle-orm';
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessagePayload } from 'discord.js';
import type { Client, AttachmentBuilder } from 'discord.js';
import { schema } from './db/index.js';
import type { Ctx } from './context.js';
import { logger } from './logger.js';
import { EXPEDITION_SITES } from '../data/sites.js';
import { assetImage, attach } from './images.js';

// What a passive notification can carry. A bare string stays legal, so
// Ctx.notify's `message: string` and every one of its call sites are unaffected.
export type NotifyPayload = string | {
  content?: string;
  nonce?: string;
  enforceNonce?: boolean;
  embeds?: EmbedBuilder[];
  files?: AttachmentBuilder[];
  components?: ActionRowBuilder<ButtonBuilder>[];
  allowedMentions?: { users?: string[]; roles?: string[]; parse?: Array<'users' | 'roles' | 'everyone'> };
};

// Minimal send surface so tests can pass a fake.
export interface Sender {
  channelSend(channelId: string, payload: NotifyPayload, guildId?: string, maySend?: () => boolean): Promise<void>;
  dmSend(userId: string, payload: NotifyPayload, maySend?: () => boolean): Promise<void>;
}

// Channel deliveries ping the player; DMs do not (a DM already notifies).
// The allowedMentions whitelist is load-bearing, not decoration: src/index.ts
// sets `allowedMentions: { parse: [] }` client-wide so that /dino rename and
// /park rename cannot echo a user-supplied role mention into public content.
// A per-message value REPLACES that default rather than merging with it
// (discord.js MessagePayload#resolveBody), so naming exactly this one user id
// restores the ping without making anything else pingable. Without it the
// <@id> below renders as an inert grey chip and notifies nobody — which is
// what shipped.
// Always returns an object so callers can read `.content` without re-narrowing.
export function withMention(userId: string, payload: NotifyPayload): NotifyPayload {
  const mention = `<@${userId}>`;
  const allowedMentions = { users: [userId] };
  if (typeof payload === 'string') return { content: `${mention} ${payload}`, allowedMentions };
  return { ...payload, content: payload.content ? `${mention} ${payload.content}` : mention, allowedMentions };
}

export async function deliverNotification(sender: Sender, ctx: Ctx, userId: string, originGuildId: string | null, payload: NotifyPayload, maySend?: () => boolean): Promise<void> {
  try {
    if (maySend && !maySend()) return;
    if (originGuildId) {
      const gs = ctx.db.select().from(schema.guildSettings).where(eq(schema.guildSettings.guildId, originGuildId)).get();
      if (gs?.notifyChannelId) {
        try {
          if (maySend) await sender.channelSend(gs.notifyChannelId, withMention(userId, payload), originGuildId, maySend);
          else await sender.channelSend(gs.notifyChannelId, withMention(userId, payload));
          return;
        }
        catch (e) { logger.warn({ stage: 'channel' }, 'notify channel send failed'); }
      }
    }
    try {
      if (maySend && !maySend()) return;
      if (maySend) await sender.dmSend(userId, payload, maySend);
      else await sender.dmSend(userId, payload);
      return;
    }
    catch (e) { logger.warn({ stage: 'dm' }, 'notify DM failed'); }
    // silent
  } catch (e) { logger.warn({ stage: 'route' }, 'notify delivery failed'); }
}

class DmSetupError extends Error {}

export type CareDeliveryOutcome = 'delivered' | 'blocked' | 'retryable' | 'uncertain';

/** Care alerts are private. Once a message may have reached Discord, a timeout is ambiguous. */
export async function sendCareDm(sender: Sender, userId: string, payload: NotifyPayload, maySend?: () => boolean): Promise<CareDeliveryOutcome> {
  try {
    if (maySend) await sender.dmSend(userId, payload, maySend);
    else await sender.dmSend(userId, payload);
    return 'delivered';
  } catch (error) {
    // A final HTTP rejection may follow an earlier uncertain POST inside the SDK.
    if (!(error instanceof DmSetupError)) return 'uncertain';
    const cause = error.cause;
    const status = typeof cause === 'object' && cause !== null && 'status' in cause ? cause.status : undefined;
    if (typeof status === 'number' && [408, 429, 500, 502, 503, 504].includes(status)) return 'retryable';
    const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
    if (status === undefined && typeof code === 'string' && ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return 'retryable';
    return 'blocked';
  }
}

export function clientSender(client: Client): Sender {
  return {
    async channelSend(channelId, payload, guildId, maySend) {
      const ch = await client.channels.fetch(channelId);
      if (maySend) {
        if (!ch || ch.type !== ChannelType.GuildText || ch.guildId !== guildId) throw new Error('channel not sendable');
        const message = MessagePayload.create(ch, payload).resolveBody();
        await message.resolveFiles();
        if (maySend()) await ch.send(message);
        return;
      }
      if (ch && ch.isTextBased() && 'send' in ch) await (ch as { send(p: NotifyPayload): Promise<unknown> }).send(payload);
      else throw new Error('channel not sendable');
    },
    async dmSend(userId, payload, maySend) {
      let channel;
      try { channel = await client.users.createDM(userId); }
      catch (cause) { throw new DmSetupError('Could not open the DM channel', { cause }); }
      if (maySend) {
        if (!maySend()) return;
        const message = MessagePayload.create(channel, typeof payload === 'string' ? { content: payload } : payload);
        message.resolveBody();
        await message.resolveFiles();
        if (maySend()) await channel.send(message);
        return;
      }
      await channel.send(payload);
    },
  };
}

export function eggHatchHandler(sender: Sender, ctx: Ctx) {
  return async (t: { userId: string; refId: number; originGuildId: string | null }) => {
    try {
      const egg = ctx.db.select().from(schema.eggs).where(eq(schema.eggs.id, t.refId)).get();
      const maySend = () => !!ctx.db.select({ id: schema.eggs.id }).from(schema.eggs)
        .where(and(eq(schema.eggs.id, t.refId), eq(schema.eggs.userId, t.userId))).get();
      if (!egg) return;   // already hatched/removed
      const embed = new EmbedBuilder().setColor(0xf1c40f)
        .setTitle('🥚 Egg ready')
        .setDescription(`Your ${egg.rarity} egg is ready to hatch! Use \`/hatch egg:${egg.id}\`.`);
      const payload: NotifyPayload & { embeds: EmbedBuilder[] } = { embeds: [embed] };
      attach(embed, payload, 'thumbnail', assetImage('eggs', egg.rarity, String(egg.id)));
      payload.components = [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`hatch:crack:${egg.id}`)
          .setLabel('🥚 Hatch').setStyle(ButtonStyle.Primary))];
      await deliverNotification(sender, ctx, t.userId, t.originGuildId, payload, maySend);
    } catch (e) { logger.warn({ err: e }, 'notify handler failed'); }
  };
}
export function breedingReadyHandler(sender: Sender, ctx: Ctx) {
  return async (t: { userId: string; refId: number; originGuildId: string | null }) => {
    try {
      const b = ctx.db.select().from(schema.breedings).where(eq(schema.breedings.id, t.refId)).get();
      const maySend = () => !!ctx.db.select({ id: schema.breedings.id }).from(schema.breedings)
        .where(and(eq(schema.breedings.id, t.refId), eq(schema.breedings.userId, t.userId))).get();
      if (!b || b.claimedAt) return;
      const embed = new EmbedBuilder().setColor(0x9b59b6)
        .setTitle('🧬 Breeding complete')
        .setDescription('Your pairing has produced an egg! Use `/breed claim` to collect it.');
      const payload: NotifyPayload & { embeds: EmbedBuilder[] } = { embeds: [embed] };
      // t.userId seeds the banner — the player this DM is addressed to, the same seed
      // /breed's own screens use, so the notification and the command agree on the face.
      attach(embed, payload, 'image', assetImage('banners', 'gene_lab', t.userId));
      payload.components = [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`breed:claim:${b.id}`)
          .setLabel('🧬 Claim').setStyle(ButtonStyle.Primary))];
      await deliverNotification(sender, ctx, t.userId, t.originGuildId, payload, maySend);
    } catch (e) { logger.warn({ err: e }, 'notify handler failed'); }
  };
}
export function expeditionReturnHandler(sender: Sender, ctx: Ctx) {
  return async (t: { userId: string; refId: number; originGuildId: string | null }) => {
    try {
      const exp = ctx.db.select().from(schema.expeditions).where(eq(schema.expeditions.id, t.refId)).get();
      const maySend = () => !!ctx.db.select({ id: schema.expeditions.id }).from(schema.expeditions)
        .where(and(eq(schema.expeditions.id, t.refId), eq(schema.expeditions.userId, t.userId), isNull(schema.expeditions.claimedAt))).get();
      if (!exp || exp.userId !== t.userId || exp.claimedAt !== null) return;
      const site = EXPEDITION_SITES[exp.siteId];
      const embed = new EmbedBuilder().setColor(0xe8590c)
        .setTitle(`🧭 ${site.name} — your expedition has returned!`)
        .setDescription('Use `/expedition claim` to collect the egg, cash, and food.');
      const payload: NotifyPayload & { embeds: EmbedBuilder[] } = { embeds: [embed] };
      // t.userId seeds the banner — the player this DM is addressed to, the same seed
      // /expedition's own screens use, so the notification and the command agree on the face.
      attach(embed, payload, 'image', assetImage('sites', `${exp.siteId}-banner`, t.userId));
      payload.components = [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`exp:claim:${t.userId}:${exp.id}`)
          .setLabel('🧭 Claim').setStyle(ButtonStyle.Primary))];
      await deliverNotification(sender, ctx, t.userId, t.originGuildId, payload, maySend);
    } catch (e) { logger.warn({ err: e }, 'notify handler failed'); }
  };
}
