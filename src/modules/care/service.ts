import { escapeMarkdown } from 'discord.js';
import { defangLinks, individualName } from '../../core/text.js';
import { createHash } from 'node:crypto';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import type { Ctx } from '../../core/context.js';
import type { Species, Diet, Rarity } from '../../data/types.js';
import { FOODS, foodsForDiet, type FoodDef, type FoodId } from '../../data/foods.js';
import { RARITY } from '../../data/rarity.js';
import { getSpecies } from '../../data/species/index.js';
import { currentHunger, escapeMoment, paddockFit } from '../../core/clock.js';
import { settleEscapes } from '../park/escapes.js';
import { toClockDinos } from '../park/service.js';
import { withIncomeChange } from '../park/income.js';
import { recomputeRating } from '../park/rating.js';
import { PADDOCKS } from '../../data/paddocks.js';
import { RECAPTURE_FEE_HOURS, REGULAR_MEAL_MAX } from '../../data/care.js';
import { modProduct } from '../../data/traits.js';
import { track } from '../../core/stats.js';
import { preserveIssuedSeason, trackSeasonAction } from '../daily/season.js';
import { eventMods } from '../../core/world.js';
import { InsufficientFundsError } from '../../core/economy.js';
import { parkControlKey } from '../park/control-key.js';
import { foodEmoji } from '../../core/emojis.js';

export class CareError extends Error {}

// Feed cost in food units, after trait modifiers and the day's world event.
// Floored at 1: a discount must never make feeding free. Forward-looking guard,
// not currently exercised: the lowest pre-floor value reachable today is 2.625
// (common's feedCost 5 * voracious's 0.70 * cold_snap's 0.75 — the one-trait-per-
// domain rule means no second care-domain trait discount can stack on top), so
// the floor can't trigger yet. It exists so a future cheaper food tier or a
// stronger discount can't make feeding free.
// `now` is REQUIRED, not defaulted, for the same reason hungerAt's drainMs is:
// a default would let a call site silently keep the unmodified cost.
export function feedCostFor(rarity: Rarity, traits: string[], now: number): number {
  return Math.max(1, Math.round(
    RARITY[rarity].feedCost * modProduct(traits, 'feed') * eventMods(now).feedCost,
  ));
}

function pickFood(ctx: Ctx, userId: string, diet: Diet, cost: number): FoodDef | null {
  const inv = ctx.economy.getFoodInventory(userId);
  return foodsForDiet(diet).find((f) => (inv[f.id] ?? 0) >= cost) ?? null;
}

// The single fact behind every "why was this one skipped" surface: the largest stack
// of that diet the player actually holds. pickFood returns null for two genuinely
// different reasons — an empty pantry, and a pantry that is merely short — and quoting
// the wrong one sends players to /shop food while the stock they need sits in plain
// sight. Falls back to the tier-1 food (foodsForDiet is tier-sorted), which is both the
// cheapest restock and the one the empty-pantry wording already names.
function bestStock(ctx: Ctx, userId: string, diet: Diet): { food: FoodDef; qty: number } {
  const inv = ctx.economy.getFoodInventory(userId);
  const foods = foodsForDiet(diet);
  let best = { food: foods[0], qty: inv[foods[0].id] ?? 0 };
  for (const f of foods) {
    const qty = inv[f.id] ?? 0;
    if (qty > best.qty) best = { food: f, qty };
  }
  return best;
}

function stockPhrase(stock: { food: FoodDef; qty: number }, diet: Diet): string {
  return stock.qty > 0 ? `**${stock.qty} ${stock.food.name}**` : `**no ${diet} food**`;
}

// A skipped dino carries everything the player needs in order to act on it: which dino,
// what diet it eats, and the exact unit cost. feedAll computes all three at the skip
// point already; the original shape returned bare ids and threw the rest away, leaving
// every surface able to print only a count.
export interface FeedSkip { id: number; name: string; diet: Diet; cost: number }

export function feedDino(context: Ctx, userId: string, dinoId: number, foodId?: string,
  prepareAction?: (at: number) => Ctx):
    { species: Species; food: FoodDef; cost: number; name: string; topUp: boolean } {
  return withIncomeChange(context, [userId], now => {
    const ctx = { ...context, now: () => now };
    const dino = ctx.db.select().from(schema.dinos)
      .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, userId))).get();
    if (!dino) throw new CareError('You do not own that dino.');
    if (dino.escapedAt !== null) throw new CareError('That dino has escaped — rescue it first.');
    const species = getSpecies(dino.speciesId);
    const cost = feedCostFor(species.rarity, dino.traits, ctx.now());
    const fullness = currentHunger(dino, now);
    const topUp = fullness > REGULAR_MEAL_MAX;
    const wait = `Regular meals start at ${REGULAR_MEAL_MAX}% fullness or lower. No food spent. Choose a premium food with /feed one to add fullness sooner.`;
    let food: FoodDef;
    if (foodId) {
      const chosen = (FOODS as Record<string, FoodDef | undefined>)[foodId];
      if (!chosen) throw new CareError('Unknown food.');
      if (chosen.diet !== species.diet)
        throw new CareError(`${species.name} is a ${species.diet} — it won't eat ${chosen.name}.`);
      food = chosen;
    } else {
      if (topUp) {
        const basic = foodsForDiet(species.diet)[0];
        if (fullness >= basic.fillTo) {
          const hint = foodsForDiet(species.diet).some(f => f.fillTo > fullness)
            ? ' Choose a premium food explicitly to add more.' : '';
          throw new CareError(`Your ${species.name} is already at least ${basic.fillTo}% full. No ${basic.name} spent.${hint}`);
        }
        throw new CareError(wait);
      }
      const picked = pickFood(ctx, userId, species.diet, cost);
      if (!picked) {
        // Two causes, two messages: telling a player holding 12 Fish that they have no
        // carnivore food is a false statement, not merely a vague one.
        const stock = bestStock(ctx, userId, species.diet);
        throw new CareError(stock.qty > 0
          ? `Your ${species.name} needs ${cost} ${stock.food.name} — you only have ${stock.qty}.`
            + ` Buy more with /shop food.`
          : `You have no ${species.diet} food — buy ${foodsForDiet(species.diet)[0].name} with /shop food.`);
      }
      food = picked;
    }
    if (fullness >= food.fillTo) {
      throw new CareError(`Your ${species.name} is already at least ${food.fillTo}% full. No ${food.name} spent.`);
    }
    if (topUp && food.tier === 1) throw new CareError(wait);
    const prepared = prepareAction ? { ...prepareAction(now), now: ctx.now } : ctx;
    prepared.economy.apply(userId, { foods: { [food.id]: -cost } }, `feed:${species.id}`, now);
    ctx.db.update(schema.dinos).set({ hunger: food.fillTo, lastFedAt: now, storedHungerAgeMs: 0, hungerHistory: [], habitatClock: null })
      .where(eq(schema.dinos.id, dinoId)).run();
    // A premium top-up can improve the rating even though it earns no meal credit.
    if (topUp) preserveIssuedSeason(prepared, userId, now);
    else trackSeasonAction(prepared, userId, 'dinos_fed', 1, dino.lotId !== null ? 'feed' : undefined);
    recomputeRating(ctx, userId);
    return { species, food, cost, topUp, name: individualName(dino.nickname, species.name) };
  });
}

// Both delivery attempts share the same meal. Feeding changes the recorded time
// or fill even if the first meal happens at the exact instant of rescue.
function rescueMealKey(park: string, id: number, lastFedAt: number, hunger: number) {
  return createHash('sha256').update(JSON.stringify([park, id, lastFedAt, hunger])).digest('base64url').slice(0, 22);
}

// The receipt carries the original, non-reused animal ID. A missing animal must not
// settle escapes, refresh a profile or prepare a board in the player's replacement park.
export function feedRescuedDino(ctx: Ctx, userId: string, dinoId: number, key?: string, prepareAction?: (at: number) => Ctx) {
  return ctx.db.transaction(() => {
    const now = ctx.now();
    const dino = ctx.db.select().from(schema.dinos)
      .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, userId))).get();
    if (!dino) throw new CareError('You do not own that dino.');
    // Older private receipts predate state keys. The router verifies the exact ID on the source message.
    if (key !== undefined && key !== rescueMealKey(parkControlKey(ctx, userId)!, dinoId, dino.lastFedAt, dino.hunger)) {
      throw new CareError('This meal has changed or was already served. Open /feed one to check again.');
    }
    if (dino.escapedAt !== null || settleEscapes(ctx, userId, now).includes(dinoId)) {
      return { error: 'That dino has escaped — rescue it first.' };
    }
    const fullness = currentHunger(dino, now);
    if (fullness > REGULAR_MEAL_MAX) {
      return { fullness, name: individualName(dino.nickname, getSpecies(dino.speciesId).name) };
    }
    try {
      return feedDino({ ...ctx, now: () => now }, userId, dinoId, undefined, prepareAction);
    } catch (error) {
      // The meal savepoint rolled back. Preserve other animals' settled escapes on a food shortage.
      if (error instanceof CareError) return { error: error.message };
      throw error;
    }
  }, { behavior: 'immediate' });
}

function planBulkFeed(ctx: Ctx, userId: string, includeStored: boolean, now: number) {
  const { clockDinos, dinos } = toClockDinos(ctx, userId);
  const inventory = { ...ctx.economy.getFoodInventory(userId) };
  const meals: { id: number; stored: boolean; food: FoodDef; cost: number; lastFedAt: number; priorFill: number }[] = [];
  const skipped: FeedSkip[] = [];
  const spent: Partial<Record<FoodId, number>> = {};
  const extra: Partial<Record<FoodId, number>> = {};
  const candidates = dinos.flatMap((d, i) => {
    if ((!includeStored && d.lotId === null) || escapeMoment(clockDinos[i], now) !== null) return [];
    const hunger = currentHunger(d, now);
    return hunger <= REGULAR_MEAL_MAX ? [{ d, species: clockDinos[i].species, hunger }] : [];
  }).sort((a, b) => Number(a.d.lotId === null) - Number(b.d.lotId === null) || a.hunger - b.hunger || a.d.id - b.d.id);
  for (const { d, species } of candidates) {
    const cost = feedCostFor(species.rarity, d.traits, now);
    const food = foodsForDiet(species.diet).find(f => (inventory[f.id] ?? 0) >= cost);
    if (!food) {
      skipped.push({ id: d.id, name: d.nickname ?? species.name, diet: species.diet, cost });
      continue;
    }
    const stored = d.lotId === null;
    meals.push({ id: d.id, stored, food, cost, lastFedAt: d.lastFedAt, priorFill: d.hunger });
    inventory[food.id] = (inventory[food.id] ?? 0) - cost;
    spent[food.id] = (spent[food.id] ?? 0) + cost;
    if (stored) extra[food.id] = (extra[food.id] ?? 0) + cost;
  }
  return { meals, spent, extra, skipped };
}

function mealKey(ctx: Ctx, userId: string, plan: ReturnType<typeof planBulkFeed>) {
  const terms = [...plan.meals].sort((a, b) => a.id - b.id).map(m => [m.id, m.stored, m.food.id, m.cost, m.lastFedAt, m.priorFill]);
  return createHash('sha256').update(JSON.stringify([parkControlKey(ctx, userId), terms, plan.skipped.length])).digest('base64url').slice(0, 22);
}

export function previewStoredMeals(ctx: Ctx, userId: string, includeStored = true) {
  const plan = planBulkFeed(ctx, userId, includeStored, ctx.now());
  const key = (includeStored ? '' : 'h.') + mealKey(ctx, userId, plan);
  return { key, total: plan.spent, extra: plan.extra,
    fed: plan.meals.length, stored: plan.meals.filter(m => m.stored).length, skipped: plan.skipped.length,
    shortage: plan.meals.length ? '' : feedSkipReport(ctx, userId, plan.skipped) };
}

export const EXPIRED_MEALS = 'That meal request expired. Open /feed all again. No food spent.';

export { parkRequestState as mealRequestState } from '../park/control-key.js';

// Read the issuing park and its replacement controls in one snapshot.
// Keep the committed receipt even if the original account no longer exists.
export function mealReceiptView<T>(ctx: Ctx, owner: string, park: string, render: () => T) {
  return ctx.db.transaction(() =>
    parkControlKey(ctx, owner) === park ? render() : { embeds: [], components: [] });
}

// The alert, Animals tab and Hub can outlive a reset. Hold the writer lock
// from checking the card's park key through escape settlement and charging.
export function feedFromCard(ctx: Ctx, userId: string, park: string | undefined, prepareAction?: () => Ctx, quote?: string) {
  return ctx.db.transaction(() => {
    if (!park || parkControlKey(ctx, userId) !== park) return;
    settleEscapes(ctx, userId);
    const meal = feedAll(ctx, userId, quote, prepareAction);
    return { ...meal, report: feedSkipReport(ctx, userId, meal.skipped) };
  }, { behavior: 'immediate' });
}

export function feedAll(context: Ctx, userId: string, storedQuote?: string, prepareAction?: () => Ctx) {
  return withIncomeChange(context, [userId], now => {
    const ctx = { ...context, now: () => now };
    const housed = storedQuote?.startsWith('h.');
    const plan = planBulkFeed(ctx, userId, storedQuote !== undefined && !housed, now);
    if (storedQuote !== undefined && (housed ? storedQuote.slice(2) : storedQuote) !== mealKey(ctx, userId, plan)) {
      throw new CareError('This meal plan has changed. Open /feed all again for current costs. No food spent.');
    }
    const progress = prepareAction?.();
    if (plan.meals.length) {
      const stored = plan.meals.filter(meal => meal.stored).length;
      trackSeasonAction(progress ? { ...progress, now: ctx.now } : ctx, userId, 'dinos_fed', plan.meals.length, stored < plan.meals.length ? 'feed' : undefined);
      ctx.economy.chargeFeedBatch(userId, { housed: plan.meals.length - stored, stored, foods: plan.spent }, now);
      const byFullness = new Map<number, number[]>();
      for (const meal of plan.meals) {
        const ids = byFullness.get(meal.food.fillTo);
        if (ids) ids.push(meal.id);
        else byFullness.set(meal.food.fillTo, [meal.id]);
      }
      // Leave room for the other bound parameters on SQLite builds with a 999-variable limit.
      for (const [hunger, ids] of byFullness) {
        for (let i = 0; i < ids.length; i += 500) {
          ctx.db.update(schema.dinos).set({ hunger, lastFedAt: now,
            storedHungerAgeMs: 0, hungerHistory: [], habitatClock: null })
            .where(and(eq(schema.dinos.userId, userId), inArray(schema.dinos.id, ids.slice(i, i + 500)))).run();
        }
      }
      recomputeRating(ctx, userId);
    }
    return { fed: plan.meals.map(m => m.id), skipped: plan.skipped, spent: plan.spent };
  });
}

// How many dinos one diet's line names before it collapses to "+N more". Six keeps the
// worst case (both diets, long nicknames) well inside the 2000-character message content
// limit, which the alert Feed all button's i.update writes into directly.
const SKIP_NAMES_SHOWN = 6;

/**
 * The player-facing answer to "which ones were not fed, and what do they need".
 * Grouped by DIET rather than per dino because the remedy is a single purchase per diet;
 * diets appear in the order feedAll skipped them (hungriest first). Stock is read fresh
 * rather than captured at the skip point, because feedAll keeps spending after a skip — a
 * captured figure would disagree with the pantry the player is about to open.
 * Returns '' when nothing was skipped, so callers can test it as the whole condition.
 */
export function feedSkipReport(ctx: Ctx, userId: string, skipped: FeedSkip[]): string {
  if (!skipped.length) return '';
  const byDiet = new Map<Diet, FeedSkip[]>();
  for (const s of skipped) {
    const group = byDiet.get(s.diet);
    if (group) group.push(s); else byDiet.set(s.diet, [s]);
  }
  const lines = [`⚠️ **${skipped.length} skipped — not enough food**`];
  for (const [diet, group] of byDiet) {
    const stock = bestStock(ctx, userId, diet);
    const need = group.reduce((sum, s) => sum + s.cost, 0);
    lines.push(`${foodEmoji(stock.food.id)}**${diet[0].toUpperCase()}${diet.slice(1)}**`
      + ` — need **${need}**, you have ${stockPhrase(stock, diet)}`);
    const named = group.slice(0, SKIP_NAMES_SHOWN).map((s) => `#${s.id} ${escapeMarkdown(defangLinks(s.name))} (${s.cost})`);
    const rest = group.length - named.length;
    lines.push(`└ ${named.join(' · ')}${rest > 0 ? ` · +${rest} more` : ''}`);
  }
  lines.push('Restock with `/shop food`.');
  return lines.join('\n');
}

export interface RescueItem { id: number; escapedAt: number; fee: number; name: string }

export function rescueFee(species: Species): number {
  return RECAPTURE_FEE_HOURS * RARITY[species.rarity].incomePerHr;
}

export function escapedRoster(ctx: Ctx, userId: string): RescueItem[] {
  return ctx.db.select().from(schema.dinos).where(and(eq(schema.dinos.userId, userId), isNotNull(schema.dinos.escapedAt)))
    .orderBy(schema.dinos.id).all().map(d => {
      const species = getSpecies(d.speciesId);
      return { id: d.id, escapedAt: d.escapedAt!, fee: rescueFee(species), name: individualName(d.nickname, species.name) };
    });
}

function rescueTerms(ctx: Ctx, userId: string, dinoId: number, quote?: RescueItem) {
  const dino = ctx.db.select().from(schema.dinos)
    .where(and(eq(schema.dinos.id, dinoId), eq(schema.dinos.userId, userId))).get();
  if (!dino) throw new CareError('You do not own that dino.');
  if (dino.escapedAt === null) throw new CareError('That dino has not escaped.');
  const species = getSpecies(dino.speciesId);
  const lot = dino.lotId != null
    ? ctx.db.select().from(schema.lots).where(eq(schema.lots.id, dino.lotId)).get() : undefined;
  // An owner can unassign a dinosaur after it escapes. Keep its usual rescue fee.
  const fit = lot && lot.type === 'paddock' ? paddockFit(species, PADDOCKS[lot.kind], lot.decor) : 0.5;
  const fee = rescueFee(species);
  const name = individualName(dino.nickname, species.name);
  if (quote && (quote.escapedAt !== dino.escapedAt || quote.fee !== fee || quote.name !== name))
    throw new CareError('A selected rescue changed.');
  const newHunger = Math.min(100, Math.round(50 / fit));   // comfort re-evaluates to ~0.5 (spec §3.4)
  return { dinoId, fee, species, newHunger, name, escapedAt: dino.escapedAt };
}

export function quoteRescue(ctx: Ctx, userId: string, id: number) {
  const { fee, name, escapedAt } = rescueTerms(ctx, userId, id);
  const wallet = ctx.db.select({ cash: schema.users.cash }).from(schema.users).where(eq(schema.users.discordId, userId)).get()!;
  const shortfall = wallet.cash < fee ? new InsufficientFundsError('cash', fee, wallet.cash) : undefined;
  return { item: { id, fee, name, escapedAt }, shortfall };
}

function recapture(ctx: Ctx, userId: string, terms: ReturnType<typeof rescueTerms>, now: number) {
  const { dinoId, fee, species, newHunger, name } = terms;
  ctx.economy.apply(userId, { cash: -fee }, `rescue:${species.id}`, now);
  ctx.db.update(schema.dinos).set({ hunger: newHunger, lastFedAt: now, storedHungerAgeMs: 0, hungerHistory: [], habitatClock: null, escapedAt: null })
    .where(eq(schema.dinos.id, dinoId)).run();
  track(ctx, userId, 'dinos_rescued', 1);
  return { fee, species, name };
}

export function rescueDino(context: Ctx, userId: string, dinoId: number): { fee: number; species: Species; name: string } {
  return withIncomeChange(context, [userId], now => {
    const ctx = { ...context, now: () => now };
    const result = recapture(ctx, userId, rescueTerms(ctx, userId, dinoId), now);
    recomputeRating(ctx, userId);
    return result;
  });
}

export function rescueSelected(context: Ctx, userId: string, parkKey: string, items: RescueItem[], expiresAt: number,
  prepareAction?: (at: number) => Ctx) {
  return withIncomeChange(context, [userId], now => {
    const ctx = { ...context, now: () => now };
    // Lock acquisition can outlast a quote even after a timely Discord acknowledgement.
    if (now >= expiresAt || !items.length || new Set(items.map(d => d.id)).size !== items.length
        || parkControlKey(ctx, userId) !== parkKey)
      throw new CareError('This rescue list expired. Open /rescue again.');
    const total = items.reduce((sum, item) => sum + item.fee, 0);
    const wallet = ctx.db.select({ cash: schema.users.cash }).from(schema.users).where(eq(schema.users.discordId, userId)).get()!;
    if (wallet.cash < total) throw new InsufficientFundsError('cash', total, wallet.cash);
    // Verify every quoted escape and fee under the write lock before preparing daily progress.
    const terms = items.map(item => rescueTerms(ctx, userId, item.id, item));
    const prepared = { ...(prepareAction?.(now) ?? ctx), now: ctx.now };
    for (const term of terms) recapture(prepared, userId, term, now);
    recomputeRating(ctx, userId);
    const mealKey = terms.length === 1 ? rescueMealKey(parkKey, terms[0].dinoId, now, terms[0].newHunger) : undefined;
    return { total, mealKey };
  });
}
