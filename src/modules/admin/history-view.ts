import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction } from 'discord.js';
import { and, asc, desc, eq, gt, lt } from 'drizzle-orm';
import { clickedIdIsOnMessage } from '../../core/components.js';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { OWNER_HISTORY_TTL } from './history.js';

const entries = schema.ownerActions;
function button(label: string, userId: string, id: number, part = 0) {
  return new ButtonBuilder().setStyle(ButtonStyle.Secondary).setLabel(label)
    .setCustomId(`admin:history:${userId}:${id}:${part}`);
}

function visible(ctx: Ctx, target: string) {
  return and(eq(entries.userId, target), gt(entries.createdAt, ctx.now() - OWNER_HISTORY_TTL));
}

export function historyRow(ctx: Ctx, target: string) {
  const last = ctx.db.select({ id: entries.id }).from(entries)
    .where(visible(ctx, target)).orderBy(desc(entries.id)).get();
  return new ActionRowBuilder<ButtonBuilder>().addComponents(button('History', target, last?.id ?? 0));
}

// Each button points at a specific event, even if another action commits
// between clicks. Expired or erased records cannot slide onto a new park.
function historyCard(ctx: Ctx, target: string, id: number, part: number) {
  const scope = visible(ctx, target);
  const entry = ctx.db.select().from(entries).where(and(scope, eq(entries.id, id))).get();
  if (!entry) return {
    content: id ? 'That record is no longer available. Reopen /admin inspect.'
      : 'No recorded owner actions in the past 30 days when this inspection opened.',
    embeds: [], components: [],
  };
  const neighbor = (older: boolean) => ctx.db.select({ id: entries.id }).from(entries)
    .where(and(scope, (older ? lt : gt)(entries.id, id)))
    .orderBy((older ? desc : asc)(entries.id)).get();
  const newer = neighbor(false);
  const older = neighbor(true);
  const lines = Object.entries(entry.changes).map(([key, value]) =>
    key + ' ' + (typeof value === 'number' ? value : value.join(' → ')));
  const chunks: string[] = [];
  let body = '';
  for (const line of lines) {
    if (body.length + line.length + 1 > 1600 && body) {
      chunks.push(body);
      body = '';
    }
    body += (body ? '\n' : '') + line;
    while (body.length > 1600) {
      chunks.push(body.slice(0, 1600));
      body = body.slice(1600);
    }
  }
  chunks.push(body || 'No change to recorded totals.');
  if (part >= chunks.length) return;
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (newer) row.addComponents(button('Newer', target, newer.id));
  if (part) row.addComponents(button('Previous part', target, id, part - 1));
  if (part + 1 < chunks.length) row.addComponents(button('Next part', target, id, part + 1));
  if (older) row.addComponents(button('Older', target, older.id));
  const page = chunks.length > 1 ? ` · Part ${part + 1}/${chunks.length}` : '';
  const header = `**Owner history · Park ${target} · Last 30 days**\n`
    + `${entry.role} · ${entry.action} · <t:${Math.floor(entry.createdAt / 1000)}:F>${page}`;
  return { content: header + '\n' + chunks[part], embeds: [], components: row.components.length ? [row] : [] };
}

export async function historyButton(ctx: Ctx, i: ButtonInteraction) {
  const match = /^admin:history:([a-zA-Z0-9_-]{1,24}):(\d{1,16}):(\d{1,8})$/.exec(i.customId);
  if (!match || !Number.isSafeInteger(Number(match[2])) || i.user.id !== ctx.config.ownerId
    || !i.message.flags.has(MessageFlags.Ephemeral) || !clickedIdIsOnMessage(i)) {
    await i.deferUpdate();
    return;
  }
  const card = ctx.db.transaction(() => historyCard(ctx, match[1], Number(match[2]), Number(match[3])));
  if (!card) { await i.deferUpdate(); return; }
  await i.update({ ...card, allowedMentions: { parse: [] } });
}
