import { createHash, randomUUID } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type ButtonInteraction } from 'discord.js';
import { parkControlKey } from '../park/control-key.js';
import type { Ctx } from '../../core/context.js';
import { logger } from '../../core/logger.js';
import { TRADE_EXPIRY_MS } from '../../data/trade.js';
import { AdminError, adminFastForward } from './service.js';
import { finishDigClockChange } from '../expeditions/claim-clock.js';

const PAGE_SIZE = 6;
const PREVIEW_MS = 5 * 60_000;
const timestamp = (ms: number) => `<t:${Math.floor(ms / 1000)}:f>`;

const TRADE_SQL = "SELECT id, from_user AS a, to_user AS b, created_at_ms AS at, offer, request FROM trades WHERE status = 'pending' AND (from_user = ? OR to_user = ?) ORDER BY id";
const DUEL_SQL = 'SELECT id, challenger_id AS a, defender_id AS b, created_at_ms AS at, mode, result, elo_delta FROM duels WHERE (challenger_id = ? OR defender_id = ?) ORDER BY id';
interface HistoryRow { id: number; a: string; b: string; at: number }
interface PageRef { key: string; trades: number[]; duels: number[] }
const emptyPage = (): PageRef => ({ key: '', trades: [], duels: [] });
interface Counts { offers: number; records: number; practice: number }

function parkIdentity(ctx: Ctx, target: string) {
  const key = parkControlKey(ctx, target);
  if (!key) throw new AdminError('This player needs to open their own park first.');
  return key;
}

function sharedState(ctx: Ctx, target: string, savePages: boolean, practiceAt = ctx.now()) {
  const identity = parkIdentity(ctx, target);
  const hash = createHash('sha256').update(identity);
  const pages: PageRef[] = [];
  let ref = emptyPage();
  let page = createHash('sha256');
  let size = 0;
  const count = (query: string, kind: string) => {
    let n = 0;
    for (const row of ctx.db.$client.prepare<[string, string], HistoryRow>(query).iterate(target, target)) {
      const value = JSON.stringify([kind, row]);
      hash.update(value);
      if (savePages) {
        (kind === 'trade' ? ref.trades : ref.duels).push(row.id);
        page.update(value);
        if (++size === PAGE_SIZE) {
          ref.key = page.digest('hex');
          pages.push(ref);
          ref = emptyPage();
          page = createHash('sha256');
          size = 0;
        }
      }
      n++;
    }
    return n;
  };
  const offers = count(TRADE_SQL, 'trade');
  const records = count(DUEL_SQL, 'duel');
  // Bind the affected practice timers to confirmation too. Only their count
  // is displayed or kept in owner history. No new list of practice partners.
  let practice = 0;
  const locks = ctx.db.$client.prepare(`SELECT challenger_id, defender_id, until_ms FROM practice_cooldowns
    WHERE (challenger_id = ? OR defender_id = ?) AND until_ms > ?
    ORDER BY challenger_id, defender_id`);
  for (const lock of locks.iterate(target, target, practiceAt)) {
    hash.update(JSON.stringify(['practice', lock]));
    practice++;
  }
  if (savePages && (size || !pages.length)) {
    ref.key = page.digest('hex');
    pages.push(ref);
  }
  return { offers, records, practice, pages, identity, digest: hash.digest('hex') };
}

function samePark(ctx: Ctx, p: Preview): boolean {
  try { return parkIdentity(ctx, p.target) === p.identity; }
  catch (err) {
    if (err instanceof AdminError) return false;
    throw err;
  }
}

// Retrieve only the six rows shown. Their fingerprint also prevents paging into
// changed records. Confirmation separately checks the entire original snapshot.
function readPage(ctx: Ctx, p: Preview, page: number) {
  const ref = p.pages[page];
  if (!ref || !samePark(ctx, p)) return;
  const hash = createHash('sha256');
  const lines: string[] = [];
  const add = (query: string, trade: boolean, ids: number[]) => {
    if (!ids.length) return;
    const filter = ' AND id IN (' + ids.map(() => '?').join(', ') + ') ORDER BY id';
    const rows = ctx.db.$client.prepare<(string | number)[], HistoryRow>(query.replace(' ORDER BY id', filter));
    for (const row of rows.iterate(p.target, p.target, ...ids)) {
      hash.update(JSON.stringify([trade ? 'trade' : 'duel', row]));
      const at = row.at + (trade ? TRADE_EXPIRY_MS : 0);
      const peer = row.a === p.target ? row.b : row.a;
      lines.push(`${trade ? 'Trade' : 'Duel'} #${row.id} with <@${peer}> ${trade ? 'expires' : 'recorded'} ${timestamp(at)} → ${timestamp(at - p.hours * 3_600_000)}`);
    }
  };
  add(TRADE_SQL, true, ref.trades);
  add(DUEL_SQL, false, ref.duels);
  if (hash.digest('hex') === ref.key) return lines;
}

interface Preview extends Counts {
  pages: PageRef[];
  cleanup?: ReturnType<typeof setTimeout>;
  token: string;
  target: string;
  hours: number;
  expiresAt: number;
  elapsedDeadline: number;
  digest: string;
  identity: string;
  result?: string;
}

// The bot has one owner. A fresh request replaces the previous preview, and a
// restart invalidates its buttons without leaving a durable administrative action.
const previews = new WeakMap<Ctx['db'], Preview>();
function releasePreview(ctx: Ctx, preview: Preview) {
  clearTimeout(preview.cleanup);
  preview.pages = [];
  if (previews.get(ctx.db) === preview) previews.delete(ctx.db);
}
const closed = (content: string) => ({ content, components: [], allowedMentions: { parse: [] } });

function pagePayload(p: Preview, rows: string[], page: number) {
  const pages = Math.max(1, Math.ceil((p.offers + p.records) / PAGE_SIZE));
  const lines = [
    `Advance <@${p.target}> by **${p.hours} hours**? Personal timers will shift and hungry dinosaurs may escape. Open ranked challenges involving this park will expire.`,
    `**${p.offers} pending trades** may expire earlier and free daily offer slots for their senders. **${p.records} duel records** move earlier for both players and can shorten pair cooldowns.`,
  ];
  if (p.practice) lines.push(`**${p.practice} practice ${p.practice === 1 ? 'cooldown' : 'cooldowns'}** involving this park will also move earlier.`);
  lines.push(...rows);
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

export function previewFastForward(ctx: Ctx, target: string, hours: number) {
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw new AdminError('Choose 1 to 720 whole hours.');
  return ctx.db.transaction(() => {
    const state = sharedState(ctx, target, true);
    const preview: Preview = { ...state, token: randomUUID(), target, hours, expiresAt: ctx.now() + PREVIEW_MS,
      elapsedDeadline: performance.now() + PREVIEW_MS };
    const rows = readPage(ctx, preview, 0);
    if (!rows) throw new AdminError('Could not read the preview. Open it again.');
    const replaced = previews.get(ctx.db);
    if (replaced) releasePreview(ctx, replaced);
    preview.cleanup = setTimeout(() => releasePreview(ctx, preview), PREVIEW_MS);
    preview.cleanup.unref();
    previews.set(ctx.db, preview);
    return pagePayload(preview, rows, 0);
  });
}

// Key by message so replacing a preview cannot let a delayed page edit reopen its controls.
const messageEdits = new Map<string, Promise<void>>();
async function editPreview(i: ButtonInteraction, render: () => ReturnType<typeof closed> | ReturnType<typeof pagePayload>) {
  const id = i.message.id;
  const queued = (messageEdits.get(id) ?? Promise.resolve()).then(async () => {
    try { await i.editReply(render()); }
    catch { logger.warn('Could not update the private admin fast-forward preview'); }
  });
  messageEdits.set(id, queued);
  try { await queued; }
  finally { if (messageEdits.get(id) === queued) messageEdits.delete(id); }
}

export async function fastForwardButton(ctx: Ctx, i: ButtonInteraction) {
  if (i.user.id !== ctx.config.ownerId) { await i.deferUpdate(); return; }
  // A failed acknowledgement must happen before any clock moves.
  await i.deferUpdate();
  const [, , token, action] = i.customId.split(':');
  const p = previews.get(ctx.db);
  if (!p || p.token !== token) {
    await editPreview(i, () => closed('This preview is closed or expired. Check the park before requesting a new preview.'));
    return;
  }
  const expired = () => ctx.now() >= p.expiresAt || performance.now() >= p.elapsedDeadline;
  if (expired()) {
    releasePreview(ctx, p);
    await editPreview(i, () => closed('Preview expired. Check the park before requesting another preview.'));
    return;
  }
  if (!p.result && action === 'cancel') p.result = 'Cancelled. The park clock stayed in place.';
  if (!p.result && action === 'apply') {
    try {
      let advanced = false;
      p.result = ctx.db.transaction(() => {
        if (expired()) return 'Preview expired. Run /admin fast-forward again.';
        // A timer can expire while this transaction is applying other changes.
        // Use one instant for the confirmed set and its corresponding UPDATE.
        const practiceAt = ctx.now();
        if (sharedState(ctx, p.target, false, practiceAt).digest !== p.digest) {
          return 'The park, pending trades, duel records or practice cooldowns changed. Run /admin fast-forward for a fresh preview.';
        }
        if (expired()) return 'Preview expired. Run /admin fast-forward again.';
        const escaped = adminFastForward(ctx, p.target, p.hours, practiceAt);
        advanced = true;
        return `Fast-forwarded <@${p.target}> by ${p.hours} hours. ${escaped} dino(s) escaped.`;
      }, { behavior: 'immediate' });
      if (advanced) finishDigClockChange(ctx, p.target);
    } catch (err) {
      if (err instanceof AdminError) p.result = err.message;
      else {
        logger.warn('Admin fast-forward transaction rolled back');
        p.result = 'The clock change failed and was rolled back. Run /admin fast-forward to try again.';
      }
    }
  }
  if (p.result) p.pages = [];
  const acknowledgedResult = p.result;
  await editPreview(i, () => {
    if (!samePark(ctx, p)) return closed('The player must open their own park and you must request a fresh preview.');
    if (acknowledgedResult) return closed(acknowledgedResult);
    if (expired()) {
      releasePreview(ctx, p);
      return closed('Preview expired. Check the park before requesting another preview.');
    }
    if (previews.get(ctx.db) !== p) return closed('This preview is closed.');
    if (p.result) return closed(p.result);
    const n = /^\d{1,8}$/.test(action ?? '') ? Number(action) : 0;
    const rows = ctx.db.transaction(() => readPage(ctx, p, n));
    if (rows) return pagePayload(p, rows, n);
    p.pages = [];
    p.result = 'The page changed or closed. Run /admin fast-forward for a fresh preview.';
    return closed(p.result);
  });
}
