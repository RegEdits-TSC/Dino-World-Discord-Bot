import { randomUUID } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, escapeMarkdown,
  type ButtonInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { clickedIdIsOnMessage } from '../../core/components.js';
import type { Ctx } from '../../core/context.js';
import { logger } from '../../core/logger.js';
import { AdminError, adminReverse, quoteReversal, type ReversalQuote } from './service.js';

const WINDOW_MS = 5 * 60_000;
interface Preview {
  owner: string;
  token: string;
  target: string;
  txId: number;
  note?: string;
  quote: ReversalQuote;
  expires: number;
  elapsedDeadline: number;
  cleanup?: NodeJS.Timeout;
}

// The button contains only a random lookup key and the action. Replacement,
// process restart and expiry all invalidate the old key.
const previews = new WeakMap<Ctx['db'], Preview>();
function close(ctx: Ctx, p: Preview) {
  clearTimeout(p.cleanup);
  if (previews.get(ctx.db) === p) previews.delete(ctx.db);
}

export async function openReversal(ctx: Ctx, i: ChatInputCommandInteraction, target: string, txId: number, note?: string) {
  const quote = quoteReversal(ctx, target, txId);
  const p: Preview = { owner: i.user.id, token: randomUUID(), target, txId, note, quote,
    expires: ctx.now() + WINDOW_MS, elapsedDeadline: performance.now() + WINDOW_MS };
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`admin:reverse:${p.token}:confirm`).setLabel('Confirm').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`admin:reverse:${p.token}:cancel`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
  const lines = [
    `**Reverse transaction #${txId} for <@${target}>?**`,
    `Balance change • **${quote.moved}**`,
    quote.sideEffect ? `Unchanged • ${quote.sideEffect}.` : 'Only this ledger entry will be offset.',
    'This uses the one reversal available for this entry.',
  ];
  if (quote.reducesFood) lines.push('Trade listings are capped at the remaining food quantity.');
  if (note?.trim()) lines.push(`DM after confirmation • ${escapeMarkdown(note.replace(/\s+/g, ' ').trim())}`);
  lines.push('Confirm within five minutes. A new preview replaces this one.');
  const previous = previews.get(ctx.db);
  if (previous) close(ctx, previous);
  p.cleanup = setTimeout(() => close(ctx, p), WINDOW_MS);
  p.cleanup.unref();
  previews.set(ctx.db, p);
  try {
    await i.reply({ content: lines.join('\n'), components: [row], flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] } });
  } catch {
    close(ctx, p);
    throw new Error('Could not show reversal preview');
  }
}

export async function reversalButton(ctx: Ctx, i: ButtonInteraction) {
  if (i.user.id !== ctx.config.ownerId || !i.message.flags.has(MessageFlags.Ephemeral) || !clickedIdIsOnMessage(i)) {
    await i.deferUpdate();
    return;
  }
  // A rejected acknowledgement must leave the transaction untouched.
  await i.deferUpdate();
  const p = previews.get(ctx.db);
  const match = /^admin:reverse:([^:]+):(confirm|cancel)$/.exec(i.customId);
  if (!match || !p || p.owner !== i.user.id || match[1] !== p.token) {
    // Never overwrite a successful receipt on a late second click.
    await i.followUp({ content: 'Preview closed or expired. Check /admin ledger with show-all: true before trying again.',
      flags: MessageFlags.Ephemeral });
    return;
  }
  close(ctx, p);
  const expired = () => ctx.now() >= p.expires || performance.now() >= p.elapsedDeadline;
  let content = 'Cancelled. No adjustment made.';
  if (expired()) content = 'Preview expired. Run /admin reverse again.';
  else if (match[2] === 'confirm') {
    try {
      const out = adminReverse(ctx, p.target, p.txId, p.note, { quote: p.quote, expired });
      content = `↩ Reversed #${out.txId} for <@${p.target}>: ${out.moved}.`
        + ` They now hold ${out.balance}.`
        + (out.sideEffect ? ` Not undone: ${out.sideEffect}.` : '')
        + (out.notified ? ' Note queued to the player.' : '');
    } catch (err) {
      if (err instanceof AdminError) content = err.message;
      else {
        logger.error('Could not verify admin reversal outcome');
        content = 'Could not verify the result. Check /admin ledger with show-all: true before trying again.';
      }
    }
  }
  try { await i.editReply({ content, components: [], allowedMentions: { parse: [] } }); }
  catch {
    logger.warn('Could not update the private reversal preview');
    await i.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }
}
