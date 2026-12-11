import { randomUUID } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type ButtonInteraction } from 'discord.js';
import { and, eq, or } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { logger } from '../../core/logger.js';
import { TRADE_EXPIRY_MS } from '../../data/trade.js';
import { getOrCreateUser } from '../park/service.js';
import { AdminError, adminFastForward } from './service.js';

function sharedState(ctx: Ctx, target: string) {
  const { users, trades, duels } = schema;
  const park = !!ctx.db.select({ id: users.discordId }).from(users).where(eq(users.discordId, target)).get();
  const offers = ctx.db.select().from(trades).where(and(eq(trades.status, 'pending'),
    or(eq(trades.fromUser, target), eq(trades.toUser, target)))).orderBy(trades.id).all();
  const records = ctx.db.select().from(duels).where(or(eq(duels.challengerId, target),
    eq(duels.defenderId, target))).orderBy(duels.id).all();
  return { park, offers, records };
}

interface Preview {
  token: string;
  target: string;
  name: string;
  hours: number;
  expiresAt: number;
  state: ReturnType<typeof sharedState>;
  result?: string;
}

// The bot has one owner. A fresh request replaces the previous preview, and a
// restart invalidates its buttons without leaving a durable administrative action.
const previews = new WeakMap<Ctx['db'], Preview>();
const PAGE_SIZE = 6;
const timestamp = (ms: number) => `<t:${Math.floor(ms / 1000)}:f>`;
const closed = (content: string) => ({ content, components: [], allowedMentions: { parse: [] } });

function pagePayload(p: Preview, requested: number) {
  const { offers, records } = p.state;
  const size = offers.length + records.length;
  const pages = Math.max(1, Math.ceil(size / PAGE_SIZE));
  const page = Math.min(pages - 1, Math.max(0, requested));
  const shift = p.hours * 3_600_000;
  const lines = [
    `Advance <@${p.target}> by **${p.hours} hours**? Personal timers will shift and hungry dinosaurs may escape.`,
    ...(p.state.park ? [] : ['Confirming also creates a park for this player.']),
    `**${offers.length} pending trades** may expire earlier. **${records.length} duel records** move earlier for both players and can shorten pair cooldowns.`,
  ];
  for (let idx = page * PAGE_SIZE; idx < Math.min(size, (page + 1) * PAGE_SIZE); idx++) {
    const t = offers[idx];
    if (t) {
      const expiry = t.createdAt + TRADE_EXPIRY_MS;
      lines.push(`Trade #${t.id} with <@${t.fromUser === p.target ? t.toUser : t.fromUser}> expires ${timestamp(expiry)} → ${timestamp(expiry - shift)}`);
    } else {
      const d = records[idx - offers.length]!;
      lines.push(`Duel #${d.id} with <@${d.challengerId === p.target ? d.defenderId : d.challengerId}> recorded ${timestamp(d.createdAt)} → ${timestamp(d.createdAt - shift)}`);
    }
  }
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
  const state = ctx.db.transaction(() => sharedState(ctx, target));
  const preview: Preview = { token: randomUUID(), target, name, hours, state, expiresAt: ctx.now() + 5 * 60_000 };
  previews.set(ctx.db, preview);
  return pagePayload(preview, 0);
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
        if (JSON.stringify(sharedState(ctx, p.target)) !== JSON.stringify(p.state)) {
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
  try {
    await i.editReply(p.result ? closed(p.result) : pagePayload(p, /^\d{1,8}$/.test(action ?? '') ? Number(action) : 0));
  } catch {
    // A repeated click can recover the committed result. Reporting an operation
    // failure here could lead the owner to run a second fast-forward.
    logger.warn('Could not update the private admin fast-forward preview');
  }
}
