import { wildHatchBonus } from '../modules/world/embeds.js';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits, MessagePayload, RESTEvents, SnowflakeUtil, Routes } from 'discord.js';
import type { Client, AttachmentBuilder, APIRequest, ResponseLike } from 'discord.js';
import { schema } from './db/index.js';
import type { Ctx } from './context.js';
import { closeMissingRetry, recordActivityDelivery, type ActivityOutcome } from './activity-history.js';
import { DAY_MS } from './clock.js';
import { deliveryErrorFields, logger } from './logger.js';
import { EXPEDITION_SITES } from '../data/sites.js';
import { assetImage, attach } from './images.js';

// What a passive notification can carry. A bare string stays legal, so
// existing text-only callers use the same delivery path as richer messages.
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
  channelSend(channelId: string, payload: NotifyPayload, guildId: string, maySendActivity?: () => boolean): Promise<void>;
  dmSend(userId: string, payload: NotifyPayload, maySendActivity?: () => boolean): Promise<void>;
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

class ChannelNotSent extends Error {}
class ArtworkUnavailable extends ChannelNotSent {}
class ChannelSetupError extends ChannelNotSent {}

// Keep the action and its explanation usable if Discord's local attachment preparation failed.
function withoutArtwork(payload: NotifyPayload): NotifyPayload {
  if (typeof payload === 'string') return payload;
  const text = [payload.content, ...(payload.embeds ?? []).flatMap(({ data }) => [
    data.title, data.description, ...(data.fields ?? []).map(field => field.name + '\n' + field.value), data.footer?.text,
  ])];
  return { content: text.filter(Boolean).join('\n').slice(0, 2000), components: payload.components,
    nonce: payload.nonce, enforceNonce: payload.enforceNonce, allowedMentions: { parse: [] } };
}

// SDK errors can carry the private message body and uploaded files.
function deliveryStatus(error: unknown): number | undefined {
  const cause = error instanceof ChannelNotSent || error instanceof DmSetupError || error instanceof DmRejected ? error.cause : error;
  return deliveryErrorFields(cause).status;
}

export async function deliverNotification(sender: Sender, ctx: Ctx, userId: string, originGuildId: string | null, payload: NotifyPayload, maySendActivity?: () => boolean): Promise<void> {
  await routeNotification(sender, ctx, userId, originGuildId, payload, maySendActivity);
}

class ActivitySkipped extends Error {}

async function routeNotification(sender: Sender, ctx: Ctx, userId: string, originGuildId: string | null, payload: NotifyPayload, maySendActivity?: () => boolean): Promise<ActivityOutcome> {
  let retryChannel = false;
  try {
    if (maySendActivity && !maySendActivity()) return 'obsolete';
    if (originGuildId) {
      const gs = ctx.db.select().from(schema.guildSettings).where(eq(schema.guildSettings.guildId, originGuildId)).get();
      if (gs?.notifyChannelId) {
        try { await sender.channelSend(gs.notifyChannelId, withMention(userId, payload), originGuildId, maySendActivity); return 'delivered'; }
        catch (error) {
          if (error instanceof ActivitySkipped) return 'obsolete';
          const status = deliveryStatus(error);
          if (maySendActivity && !(error instanceof ChannelNotSent)) {
            logger.warn({ guild: originGuildId, status }, 'activity channel delivery uncertain, skipping DM');
            return 'uncertain';
          }
          retryChannel = error instanceof ChannelSetupError && isTemporarySetupFailure(error.cause);
          if (error instanceof ArtworkUnavailable) payload = withoutArtwork(payload);
          logger.warn({ guild: originGuildId, status }, 'notify channel failed, trying DM');
        }
      }
    }
    try {
      if (maySendActivity) {
        if (!maySendActivity()) return 'obsolete';
        await sender.dmSend(userId, payload, maySendActivity);
      }
      else await sender.dmSend(userId, payload);
      return 'delivered';
    }
    catch (error) {
      if (error instanceof ActivitySkipped) return 'obsolete';
      logger.warn({ status: deliveryStatus(error), ...deliveryErrorFields(error) }, 'notify DM failed');
      const outcome = dmFailureOutcome(error);
      return retryChannel && outcome === 'blocked' ? 'retryable' : outcome;
    }
    // silent
  } catch { logger.warn('notify delivery failed'); return 'uncertain'; }
}

class DmSetupError extends Error {}
class DmRejected extends Error {}

export type CareDeliveryOutcome = 'delivered' | 'blocked' | 'retryable' | 'uncertain' | 'obsolete';

/** Care alerts are private. Once a message may have reached Discord, a timeout is ambiguous. */
export async function sendCareDm(sender: Sender, userId: string, payload: NotifyPayload, maySend?: () => boolean): Promise<CareDeliveryOutcome> {
  let eligibilityBusy = false;
  try {
    if (maySend) await sender.dmSend(userId, payload, () => {
      try { return maySend(); }
      catch (cause) {
        const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
        eligibilityBusy = typeof code === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code);
        throw cause;
      }
    });
    else await sender.dmSend(userId, payload);
    return 'delivered';
  } catch (error) {
    if (eligibilityBusy) return 'retryable'; // The guard runs before Discord submission.
    return error instanceof ActivitySkipped ? 'obsolete' : dmFailureOutcome(error);
  }
}

function dmFailureOutcome(error: unknown): Exclude<CareDeliveryOutcome, 'delivered'> {
  // A final HTTP rejection may follow an earlier uncertain POST inside the SDK.
  if (error instanceof DmRejected) return 'blocked';
  if (!(error instanceof DmSetupError)) return 'uncertain';
  return isTemporarySetupFailure(error.cause) ? 'retryable' : 'blocked';
}

function isTemporarySetupFailure(cause: unknown): boolean {
  const status = typeof cause === 'object' && cause !== null && 'status' in cause ? cause.status : undefined;
  if (typeof status === 'number') return [408, 429, 500, 502, 503, 504].includes(status);
  const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
  return status === undefined && typeof code === 'string' && ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code);
}

export function clientSender(client: Client): Sender {
  // Discord's REST client can retry a POST after losing its response. A final
  // 403 alone cannot tell us whether an earlier attempt created the message.
  type ChannelAttempt = { path: string; rejection: number | null };
  const pending = new Map<string, ChannelAttempt>();
  function observeResponse(request: APIRequest, response: ResponseLike): void {
    const body = request.data.body;
    if (request.method !== 'POST' || !body || typeof body !== 'object' || !('nonce' in body) || typeof body.nonce !== 'string') return;
    const attempt = pending.get(body.nonce);
    if (attempt && request.path === attempt.path) {
      const definite = request.retries === 0 && response.status >= 400 && response.status < 500
        && ![408, 429, 499].includes(response.status);
      attempt.rejection = definite ? response.status : null;
    }
  }
  async function submit(id: string, nonce: string, send: () => Promise<unknown>, route: 'dm' | 'channel', hasFiles: boolean) {
    const attempt: ChannelAttempt = { path: Routes.channelMessages(id), rejection: null };
    if (pending.size === 0) client.rest.on(RESTEvents.Response, observeResponse);
    pending.set(nonce, attempt);
    try {
      await send();
    } catch (cause) {
      if (attempt.rejection === null) throw cause;
      if (route === 'dm') throw new DmRejected('Discord rejected the DM', { cause });
      if (hasFiles && [400, 413, 415, 422].includes(attempt.rejection)) {
        throw new ArtworkUnavailable('Discord rejected the reminder with artwork', { cause });
      }
      throw new ChannelNotSent('Discord rejected the notification', { cause });
    } finally {
      pending.delete(nonce);
      if (pending.size === 0) client.rest.off(RESTEvents.Response, observeResponse);
    }
  }
  return {
    async channelSend(channelId, payload, guildId, maySendActivity) {
      let ch;
      try { ch = await client.channels.fetch(channelId); }
      catch (cause) { throw new ChannelSetupError('Could not open the notification channel', { cause }); }
      if (!ch || ch.type !== ChannelType.GuildText || ch.guildId !== guildId) throw new ChannelNotSent('channel not sendable');
      if (typeof payload !== 'string' && (payload.embeds?.length || payload.files?.length)) {
        const permissions = client.user && ch.permissionsFor(client.user);
        if ((payload.embeds?.length && !permissions?.has(PermissionFlagsBits.EmbedLinks))
            || (payload.files?.length && !permissions?.has(PermissionFlagsBits.AttachFiles))) {
          const plain = withoutArtwork(payload);
          if (typeof plain !== 'string') payload = { ...plain, allowedMentions: payload.allowedMentions ?? { parse: [] } };
        }
      }
      if (!maySendActivity) {
        await ch.send(payload);
        return;
      }
      const nonce = (typeof payload === 'string' ? undefined : payload.nonce) ?? SnowflakeUtil.generate().toString();
      let message;
      try {
        message = MessagePayload.create(ch, {
          ...(typeof payload === 'string' ? { content: payload } : payload), nonce, enforceNonce: true,
        }).resolveBody();
        await message.resolveFiles();
      } catch (cause) {
        throw new ArtworkUnavailable('Could not prepare the channel reminder', { cause });
      }
      if (!maySendActivity()) throw new ActivitySkipped();
      await submit(channelId, nonce, () => ch.send(message), 'channel', typeof payload !== 'string' && !!payload.files?.length);
    },
    async dmSend(userId, payload, maySendActivity) {
      let channel;
      try { channel = await client.users.createDM(userId); }
      catch (cause) { throw new DmSetupError('Could not open the DM channel', { cause }); }
      if (maySendActivity) {
        const nonce = (typeof payload === 'string' ? undefined : payload.nonce) ?? SnowflakeUtil.generate().toString();
        const message = MessagePayload.create(channel, {
          ...(typeof payload === 'string' ? { content: payload } : payload), nonce, enforceNonce: true,
        });
        try {
          message.resolveBody();
          await message.resolveFiles();
        } catch {
          if (!maySendActivity()) throw new ActivitySkipped();
          const text = withoutArtwork(payload);
          await submit(channel.id, nonce, () => channel.send({ ...(typeof text === 'string' ? { content: text } : text), nonce, enforceNonce: true }), 'dm', false);
          return;
        }
        if (!maySendActivity()) throw new ActivitySkipped();
        await submit(channel.id, nonce, () => channel.send(message), 'dm', false);
      } else {
        await channel.send(payload);
      }
    },
  };
}

function inReminderWindow(readyAt: number | null | undefined, now: number, originalReadyAt?: number): boolean {
  // A postponed activity belongs to a later dispatch even if its new deadline
  // passes during Discord setup. An admin fast-forward may move it earlier.
  return readyAt != null && (originalReadyAt === undefined || readyAt <= originalReadyAt)
    && now >= readyAt && now - readyAt <= DAY_MS;
}

// Flags are applied at startup. Leave a disabled feature's timers pending.
export function registerActivityReminders(sender: Sender, ctx: Ctx): void {
  const { modules } = ctx.config;
  if (modules.hatchery) ctx.scheduler.register('egg_hatch', eggHatchHandler(sender, ctx));
  if (modules.expeditions) ctx.scheduler.register('expedition_return', expeditionReturnHandler(sender, ctx));
  if (modules.genelab) ctx.scheduler.register('breeding_ready', breedingReadyHandler(sender, ctx));
}

export function eggHatchHandler(sender: Sender, ctx: Ctx) {
  return async (t: { userId: string; refId: number; originGuildId: string | null }) => {
    const find = () => ctx.db.select().from(schema.eggs).where(and(
      eq(schema.eggs.id, t.refId), eq(schema.eggs.userId, t.userId), isNotNull(schema.eggs.incubationStartedAt),
    )).get();
    const egg = find();
    if (!egg || egg.hatchesAt === null) { closeMissingRetry(ctx, t, 'egg_hatch'); return; }
    const currentReadyAt = () => find()?.hatchesAt;
    await recordActivityDelivery(ctx, t, 'egg_hatch', currentReadyAt, readyAt => {
      const embed = new EmbedBuilder().setColor(0xf1c40f)
        .setTitle('🥚 Egg ready')
        .setDescription(`Your ${egg.rarity} egg is ready to hatch! Use \`/hatch egg:${egg.id}\`.${wildHatchBonus(ctx.now())}`);
      const payload: NotifyPayload & { embeds: EmbedBuilder[] } = { embeds: [embed] };
      attach(embed, payload, 'thumbnail', assetImage('eggs', egg.rarity, String(egg.id)));
      payload.components = [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`hatch:crack:${egg.id}`)
          .setLabel('🥚 Hatch').setStyle(ButtonStyle.Primary))];
      return routeNotification(sender, ctx, t.userId, t.originGuildId, payload,
        () => inReminderWindow(currentReadyAt(), ctx.now(), readyAt));
    });
  };
}
export function breedingReadyHandler(sender: Sender, ctx: Ctx) {
  return async (t: { userId: string; refId: number; originGuildId: string | null }) => {
    const find = () => ctx.db.select().from(schema.breedings).where(and(
      eq(schema.breedings.id, t.refId), eq(schema.breedings.userId, t.userId), isNull(schema.breedings.claimedAt),
    )).get();
    const b = find();
    if (!b) { closeMissingRetry(ctx, t, 'breeding_ready'); return; }
    const currentReadyAt = () => find()?.readyAt;
    await recordActivityDelivery(ctx, t, 'breeding_ready', currentReadyAt, readyAt => {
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
      return routeNotification(sender, ctx, t.userId, t.originGuildId, payload,
        () => inReminderWindow(currentReadyAt(), ctx.now(), readyAt));
    });
  };
}
export function expeditionReturnHandler(sender: Sender, ctx: Ctx) {
  return async (t: { userId: string; refId: number; originGuildId: string | null }) => {
    const find = () => ctx.db.select().from(schema.expeditions).where(and(
      eq(schema.expeditions.id, t.refId), eq(schema.expeditions.userId, t.userId), isNull(schema.expeditions.claimedAt),
    )).get();
    const exp = find();
    if (!exp) { closeMissingRetry(ctx, t, 'expedition_return'); return; }
    const currentReadyAt = () => find()?.returnsAt;
    await recordActivityDelivery(ctx, t, 'expedition_return', currentReadyAt, readyAt => {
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
      return routeNotification(sender, ctx, t.userId, t.originGuildId, payload,
        () => inReminderWindow(currentReadyAt(), ctx.now(), readyAt));
    });
  };
}
