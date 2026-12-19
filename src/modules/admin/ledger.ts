import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { and, count, desc, eq, getTableColumns, sql } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import { PAGE_SIZE } from '../../core/paginate.js';
import {
  RESET_MARKER_REASON, visibleLedgerRow, movementOf, resetBoundaryOf, sideEffectNoteFor,
} from './service.js';
import type { Ctx } from '../../core/context.js';

/** The page-button slug that turns zero-movement rows back on. Never anything else. */
const SHOW_ALL_SLUG = 'all';
/** The page-button slug for the default, filtered view. Never a real setting. */
const HIDE_SLUG = '-';

/**
 * Read the show-all flag back out of a page button's customId.
 *
 * Everything after the prefix is CLIENT-supplied, so this recognises exactly one literal and
 * degrades everything else — the absent-slug placeholder, a stale id from an older deploy, a
 * forged value, an absent segment — to the DEFAULT, which hides. Degrading toward hiding is
 * the safe direction: the footer then says rows are hidden and the operator can ask for them,
 * whereas degrading toward showing would silently drop the filter the button was minted with.
 * Same discipline as parseDexFilters (src/modules/dex/service.ts).
 */
export function parseShowAll(raw?: string): boolean {
  return raw === SHOW_ALL_SLUG;
}

/**
 * The ledger's own page row: `admin:ledger:<targetId>:<page>:<all|->`.
 *
 * Built here rather than through the shared `pageRow` (src/core/paginate.ts) because that
 * customId is `<prefix>:<action>:<userId>:<page>` and has nowhere to put filter state — and
 * paging a FILTERED list without it silently returns the UNFILTERED page: wrong rows, wrong
 * count, no error. That defect already shipped once on /dex list, which is why `dexPageRow`
 * (src/modules/dex/embeds.ts) exists; teaching `pageRow` about a ledger flag would push an
 * admin concern onto its four other callers (`ach`, `hatch`, `park:dinos`, `trade:list`), so
 * the format lives beside the payload that reads it back, exactly as the dex's does.
 *
 * Worst case is 39 of Discord's 100 customId characters: 'admin:ledger:' (13) + a 19-digit
 * snowflake + ':' + a 3-digit page + ':all'. The harness validates every payload's custom_id
 * length anyway.
 */
function ledgerPageRow(targetId: string, page: number, pages: number, showAll: boolean) {
  const slug = showAll ? SHOW_ALL_SLUG : HIDE_SLUG;
  const id = (p: number) => `admin:ledger:${targetId}:${p}:${slug}`;
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(id(page - 1)).setLabel('◀ Prev').setStyle(ButtonStyle.Secondary).setDisabled(page <= 1),
    new ButtonBuilder().setCustomId(id(page + 1)).setLabel('Next ▶').setStyle(ButtonStyle.Secondary).setDisabled(page >= pages),
  );
}

// The operator's window onto tx_log.
//
// Rows that moved NOTHING are hidden unless showAll is set. They are not noise in the abstract:
// on the live table 112 of 173 rows were these, because every feed writes a zero-delta base row
// alongside its food row — so page one of a real ledger was almost entirely 'no movement' and
// the charges an operator opens this view to find sat pages back. Hiding them costs nothing,
// because there is nothing to be gained by reversing one: it moves no money AND permanently
// consumes that row's single reversal. It is a DISPLAY choice and only that — /admin reverse
// still accepts a hidden row's id if the operator types it.
export function ledgerPayload(ctx: Ctx, targetId: string, page: number, showAll = false) {
  // Read counts, boundaries, the selected entries and their reversals in one
  // snapshot. A concurrent reset must not move the boundary between reads.
  const { total, hiddenCount, resetBoundary, items, p, pages, displayName } = ctx.db.transaction(() => {
    const log = schema.txLog;
    const owner = eq(log.userId, targetId);
    const visible = visibleLedgerRow();
    const summary = ctx.db.select({
      total: count(),
      hiddenCount: showAll ? sql<number>`0` : sql<number>`count(*) filter (where not (${visible}))`,
      resetBoundary: resetBoundaryOf(),
    }).from(log).where(owner).get()!;
    const pages = Math.max(1, Math.ceil((summary.total - summary.hiddenCount) / PAGE_SIZE));
    const p = Math.min(pages, Math.max(1, Number.isFinite(page) ? Math.trunc(page) : 1));
    // Match even hidden reversals on other pages. SQLite can use the partial
    // reverses_id index for each selected row. Keep the owning park scoped.
    const items = ctx.db.select({
      ...getTableColumns(log),
      invalidTarget: sql<number>`tx_log.reverses_id is not null and not exists (
        select 1 from tx_log original where original.id = tx_log.reverses_id and original.user_id = tx_log.user_id)`,
      reversedBy: sql<number | null>`(select min(r.id) from tx_log r
        where r.reverses_id = tx_log.id and r.user_id = tx_log.user_id)`,
    }).from(log).where(showAll ? owner : and(owner, visible))
      .orderBy(desc(log.id)).limit(PAGE_SIZE).offset((p - 1) * PAGE_SIZE).all();
    const displayName = ctx.db.select({ name: schema.users.displayName }).from(schema.users)
      .where(eq(schema.users.discordId, targetId)).get()?.name;
    return { ...summary, items, p, pages, displayName };
  });
  const lines = items.map((r) => {
    if (r.reason === RESET_MARKER_REASON) {
      // Rendered distinctly from an ordinary row on purpose: it moved nothing (cash and
      // shards are both 0 by construction — see adminReset), so it must never read like a
      // charge an operator might reach for /admin reverse against.
      return `\`#${r.id}\` — account reset — every row below predates it`;
    }
    if (r.invalidTarget) return `\`#${r.id}\` — inconsistent reversal link — ${movementOf(r)}`;
    if (r.reversesId !== null) {
      return `\`#${r.id}\` ↩ reverses #${r.reversesId} — ${movementOf(r)}${r.note ? ` · ${r.note}` : ''}`;
    }
    const marks: string[] = [];
    const by = r.reversedBy;
    if (by !== null) marks.push(`already reversed by #${by}`);
    if (r.id < resetBoundary) marks.push('pre-reset');
    const tail = marks.length ? ` · **${marks.join(' · ')}**` : '';
    // Never re-derived here: sideEffectNoteFor is what adminReverse's reply prints for the
    // same row, and the two disagreeing once is why it is shared at all. movementOf is shared
    // with that same reply for the same reason.
    const effect = sideEffectNoteFor(r);
    const note = effect ? ` — ${effect}` : '';
    return `\`#${r.id}\` \`${r.reason}\` ${movementOf(r)}${note}${tail}`;
  });

  // A filtered list that cannot be told apart from a complete one is how an operator concludes
  // a charge does not exist. So the footer names the count that is missing whenever anything
  // is — and says so out loud in the other direction too, since an operator who set show-all
  // on an account that happens to have no zero-movement rows would otherwise be left checking
  // whether the option took.
  const filterNote = showAll
    ? ' · showing every row, including those that moved nothing'
    : hiddenCount
      ? ` · ${hiddenCount} row${hiddenCount === 1 ? '' : 's'} that moved nothing hidden — set show-all to list them`
      : '';

  // Named as well as numbered: a bare snowflake is not something an operator can check a
  // refund against. The id stays alongside it, the shape /admin inspect already uses.
  const who = displayName ? `${displayName} (${targetId})` : targetId;
  const embed = new EmbedBuilder()
    .setTitle(`🧾 Ledger — ${who}`)
    // 'No transactions.' would be a lie for a player whose every row was filtered away, and
    // the difference matters: one of those players has no history and the other has one this
    // view is choosing not to print. The footer carries the count either way.
    .setDescription(lines.join('\n') || (total ? 'No rows moved anything.' : 'No transactions.'))
    .setFooter({ text: `Page ${p}/${pages}${filterNote}` });
  const components: ActionRowBuilder<ButtonBuilder>[] =
    pages > 1 ? [ledgerPageRow(targetId, p, pages, showAll)] : [];
  return { embeds: [embed], components };
}
