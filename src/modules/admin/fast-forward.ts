import { createHash, randomUUID } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type ButtonInteraction } from 'discord.js';
import { and, desc, eq } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { logger } from '../../core/logger.js';
import { TRADE_EXPIRY_MS } from '../../data/trade.js';
import { getOrCreateUser } from '../park/service.js';
import { AdminError, adminFastForward, RESET_MARKER_REASON } from './service.js';

const PAGE_SIZE = 6;
const timestamp = (ms: number) => `<t:${Math.floor(ms / 1000)}:f>`;

// Stream the shared rows in primary-key order. Keep one digest and one Discord
// page in memory even when the player has years of duel history.
function sharedState(ctx: Ctx, target: string, hours: number, page: number) {
  const { users, txLog } = schema;
  const park = !!ctx.db.select({ id: users.discordId }).from(users).where(eq(users.discordId, target)).get();
  const reset = ctx.db.select({ id: txLog.id }).from(txLog)
    .where(and(eq(txLog.userId, target), eq(txLog.reason, RESET_MARKER_REASON))).orderBy(desc(txLog.id)).limit(1).get();
  const hash = createHash('sha256').update(JSON.stringify([park, reset?.id ?? null]));
  const lines: string[] = [];
  const shift = hours * 3_600_000;
  let offers = 0;
  let records = 0;
  const visible = (idx: number) => idx >= page * PAGE_SIZE && idx < (page + 1) * PAGE_SIZE;
  const pending = ctx.db.$client.prepare<[string, string], { id: number; sender: string; recipient: string; at: number }>(
    "SELECT id, from_user AS sender, to_user AS recipient, created_at_ms AS at, offer, request FROM trades WHERE status = 'pending' AND (from_user = ? OR to_user = ?) ORDER BY id");
  for (const t of pending.iterate(target, target)) {
    hash.update(JSON.stringify(['trade', t]));
    if (visible(offers)) {
      const expiry = t.at + TRADE_EXPIRY_MS;
      lines.push(`Trade #${t.id} with <@${t.sender === target ? t.recipient : t.sender}> expires ${timestamp(expiry)} → ${timestamp(expiry - shift)}`);
    }
    offers++;
  }
  const duels = ctx.db.$client.prepare<[string, string], { id: number; challenger: string; defender: string; at: number }>(
    'SELECT id, challenger_id AS challenger, defender_id AS defender, created_at_ms AS at, mode, result, elo_delta FROM duels WHERE challenger_id = ? OR defender_id = ? ORDER BY id');
  for (const d of duels.iterate(target, target)) {
    hash.update(JSON.stringify(['duel', d]));
    if (visible(offers + records)) {
      lines.push(`Duel #${d.id} with <@${d.challenger === target ? d.defender : d.challenger}> recorded ${timestamp(d.at)} → ${timestamp(d.at - shift)}`);
    }
    records++;
  }
  return { park, offers, records, lines, digest: hash.digest('hex') };
}

interface Preview {
  token: string;
  target: string;
  name: string;
  hours: number;
  expiresAt: number;
  digest: string;
  result?: string;
}

// The bot has one owner. A fresh request replaces the previous preview, and a
// restart invalidates its buttons without leaving a durable administrative action.
const previews = new WeakMap<Ctx['db'], Preview>();
const closed = (content: string) => ({ content, components: [], allowedMentions: { parse: [] } });

function pagePayload(p: Preview, state: ReturnType<typeof sharedState>, page: number) {
  const pages = Math.max(1, Math.ceil((state.offers + state.records) / PAGE_SIZE));
  const lines = [
    `Advance <@${p.target}> by **${p.hours} hours**? Personal timers will shift and hungry dinosaurs may escape.`,
    ...(state.park ? [] : ['Confirming also creates a park for this player.']),
    `**${state.offers} pending trades** may expire earlier. **${state.records} duel records** move earlier for both players and can shorten pair cooldowns.`,
  ];
  lines.push(...state.lines);
  lines.push(`Page ${page + 1}/${pages} · Preview expires <t:${Math.floor(p.expiresAt / 1000)}:R>.`);
  const row = new ActionRowBuilder<ButtonBuilder>();
  function button(action: string, label: string, style: ButtonStyle, disabled = false) {
    row.addComponents(new ButtonBuilder().setCustomId(`admin:time:${p.token}:${action}`)
      .setLabel(label).setStyle(style).setDisabled(disabled));
  }
  if (pages > 1) {
    button(String(Math.max(0, page - 1)), 'Previous', ButtonStyle.Secondary, page === 0);
    button(String(page + 1), 'Next', ButtonStyle.Secondary, page === pages - 1);
  }
  button('apply', 'Advance park clock', ButtonStyle.Danger);
  button('cancel', 'Cancel', ButtonStyle.Secondary);
  return { content: lines.join('\n'), components: [row], allowedMentions: { parse: [] } };
}

export function previewFastForward(ctx: Ctx, target: string, name: string, hours: number) {
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw new AdminError('Choose 1 to 720 whole hours.');
  const state = ctx.db.transaction(() => sharedState(ctx, target, hours, 0));
  const preview: Preview = { token: randomUUID(), target, name, hours, digest: state.digest, expiresAt: ctx.now() + 5 * 60_000 };
  previews.set(ctx.db, preview);
  return pagePayload(preview, state, 0);
}

export async function fastForwardButton(ctx: Ctx, i: ButtonInteraction) {
  if (i.user.id !== ctx.config.ownerId) { await i.deferUpdate(); return; }
  // A failed acknowledgement must happen before any clock moves.
  await i.deferUpdate();
  const [, , token, action] = i.customId.split(':');
  const p = previews.get(ctx.db);
  if (!p || p.token !== token) {
    await i.editReply(closed('This preview is closed. Check the park before requesting a new preview.'));
    return;
  }
  if (!p.result && ctx.now() >= p.expiresAt) p.result = 'Preview expired. Run /admin fast-forward again.';
  if (!p.result && action === 'cancel') p.result = 'Cancelled. The park clock stayed in place.';
  if (!p.result && action === 'apply') {
    try {
      p.result = ctx.db.transaction(() => {
        if (ctx.now() >= p.expiresAt) return 'Preview expired. Run /admin fast-forward again.';
        if (sharedState(ctx, p.target, p.hours, 0).digest !== p.digest) {
          return 'The park, pending trades or duel records changed. Run /admin fast-forward for a fresh preview.';
        }
        getOrCreateUser(ctx, p.target, p.name);
        const escaped = adminFastForward(ctx, p.target, p.hours);
        return `Fast-forwarded <@${p.target}> by ${p.hours} hours. ${escaped} dino(s) escaped.`;
      }, { behavior: 'immediate' });
    } catch {
      logger.warn('Admin fast-forward transaction rolled back');
      p.result = 'The clock change failed and was rolled back. Run /admin fast-forward to try again.';
    }
  }
  let page;
  if (!p.result) {
    const n = /^\d{1,8}$/.test(action ?? '') ? Number(action) : 0;
    const state = ctx.db.transaction(() => sharedState(ctx, p.target, p.hours, n));
    if (state.digest !== p.digest) p.result = 'Shared records changed. Run /admin fast-forward for a fresh preview.';
    else if (n < Math.max(1, Math.ceil((state.offers + state.records) / PAGE_SIZE))) page = pagePayload(p, state, n);
  }
  try {
    await i.editReply(page ?? closed(p.result ?? 'Invalid page. Run /admin fast-forward for a fresh preview.'));
  } catch {
    // A repeated click can recover the committed result. Reporting an operation
    // failure here could lead the owner to run a second fast-forward.
    logger.warn('Could not update the private admin fast-forward preview');
  }
}
