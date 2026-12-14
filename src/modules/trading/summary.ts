import type { TradeSide } from '../../core/db/schema.js';
import { EMOJI_FALLBACK } from '../../core/emojis.js';
import { FOODS, type FoodId } from '../../data/foods.js';

// Default formatter is the unicode fallback table, so autocomplete call
// sites (Discord renders custom emoji as literal text there) can call
// summarize(side) unchanged and keep their verbatim-label tests passing.
// Reply/notify call sites pass emojiTag explicitly.
export function summarize(side: TradeSide, e: (name: string) => string = (n) => EMOJI_FALLBACK[n] ?? ''): string {
  const parts: string[] = [];
  if (side.dinoIds.length) parts.push(`🦕 dinos ${side.dinoIds.join(',')}`);
  if (side.eggIds.length) parts.push(`🥚 eggs ${side.eggIds.join(',')}`);
  if (side.cash) parts.push(`${e('dw_cash')} ${side.cash}`);
  for (const [id, q] of Object.entries(side.foods)) {
    const f = FOODS[id as FoodId];
    parts.push(`${e(f?.emoji ?? 'dw_food')} ${q} ${f?.name ?? id}`);
  }
  return parts.join(' + ') || 'nothing';
}
