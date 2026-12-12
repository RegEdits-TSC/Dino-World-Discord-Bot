import { eq } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { locksFor } from '../../core/locks.js';
import { DAY_MS, currentHunger, drainMsFor, escapeAt, escapeMoment, ESCAPE_WARN_MS } from '../../core/clock.js';
import { foodsForDiet } from '../../data/foods.js';
import { settleEnergy } from '../../data/battle/energy.js';
import { energyCostFor } from '../battles/service.js';
import { incomeOpportunities } from '../park/income.js';
import { feedCostFor } from '../care/service.js';
import { eventMods } from '../../core/world.js';
import { EXPEDITION_SITES } from '../../data/sites.js';
import { modProduct } from '../../data/traits.js';
import { RARITY } from '../../data/rarity.js';
import { incubatorSlots } from '../hatchery/service.js';
import { eggOpportunities, type AvailableEgg } from './quest-timing.js';
import { BREED_MS, BREED_FEE, BREED_MIN_HUNGER, SPLICE_SHARD_COST, breedableRarity } from '../../data/breeding.js';
import { QUESTS } from '../../data/quests.js';
import { getSpecies } from '../../data/species/index.js';
import { TRADE_MIN_RATING } from '../../data/trade.js';
import { activeExpedition, expeditionFeeFor, listSites } from '../expeditions/service.js';
import { activeBreedings, breedCooldowns } from '../genelab/service.js';
import { breedingSlots, toClockDinos, type User } from '../park/service.js';
import { hasSpareDinosaurs } from '../shop/sale-eligibility.js';
import { dailyEggOffers, eggPriceAt, foodPriceAt } from '../shop/service.js';

// Check the activity and its starting resources once per new board. A daily goal
// can take several actions; hunger, battle outcomes and a willing trade partner vary during the day.
export function dailyQuestPool(ctx: Ctx, user: User, incomeTarget: number) {
  const flags = ctx.config.modules;
  const now = ctx.now();
  const owner = user.discordId;
  const park = toClockDinos(ctx, owner);
  const dinos = park.dinos.filter((_, i) => escapeMoment(park.clockDinos[i], now) === null);
  const reset = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
  const housed = dinos.filter(d => d.lotId !== null);
  const pantry = ctx.economy.getFoodInventory(owner);
  // The Hub offers Feed all only on its stocked, at-risk dinosaur signal.
  const hubFeed = !flags.care && !flags.park && flags.hub && (flags.shop || Object.values(pantry).some(n => n > 0))
    && park.clockDinos.some(d => {
      const at = escapeAt(d);
      return d.escapedAt === null && at !== null && at > now && at - now <= ESCAPE_WARN_MS;
    });
  let meals = 0;
  if (flags.care || flags.park || hubFeed) {
    const escapeTimes = new Map(park.dinos.map((d, i) => [d.id, escapeAt(park.clockDinos[i]) ?? Infinity]));
    const candidates = dinos.map(d => {
      const species = getSpecies(d.speciesId);
      const drain = drainMsFor(d.traits);
      const fullness = currentHunger(d, now);
      const ready = fullness < 100 ? now : Math.floor(now + (fullness - 100) * drain / 100) + 1;
      // The care clock determines whether a fresh meal will drain while stored.
      const afterMeal = { ...d, hunger: 100, lastFedAt: now, storedHungerAgeMs: 0, hungerHistory: [] };
      return { ready: currentHunger(d, reset - 1) < 100 ? ready : Infinity, drain, fullness,
        deadline: escapeTimes.get(d.id)!, repeats: currentHunger(afterMeal, now + 1) < 100, housed: d.lotId !== null,
        cost: feedCostFor(species.rarity, d.traits, now), foods: foodsForDiet(species.diet) };
    }).filter(d => flags.care || d.housed)
      .sort((a, b) => flags.care ? a.cost - b.cost : a.fullness - b.fullness);
    function planMeals(preferStock: boolean) {
      const roster = candidates.map(d => ({ ...d }));
      let meals = 0;
      const stock = { ...pantry };
      let budget = flags.shop ? user.cash : 0;
      // Count affordable, stat-earning meals. Consume virtual stock and money
      // once, and wait until each animal becomes hungry after premium food.
      let clock = now;
      while (meals < 8) {
        if (!flags.care && !hubFeed) {
          const next = roster.reduce((first, d) => d.ready < d.deadline ? Math.min(first, d.ready) : first, Infinity);
          if (next >= reset) break;
          clock = Math.max(clock, next);
          roster.sort((a, b) => (a.fullness - 100 * (clock - now) / a.drain) - (b.fullness - 100 * (clock - now) / b.drain));
        }
        let served = false;
        for (const d of roster) {
          if (d.ready >= Math.min(reset, d.deadline) || (!flags.care && (d.ready > clock || clock >= d.deadline))) continue;
          const stocked = preferStock ? d.foods.find(f => (stock[f.id] ?? 0) >= d.cost) : undefined;
          const food = stocked ?? d.foods.find(f => Math.max(0, d.cost - (stock[f.id] ?? 0)) * foodPriceAt(f, now) <= budget);
          if (!food) { d.ready = Infinity; continue; }
          const held = stock[food.id] ?? 0;
          budget -= Math.max(0, d.cost - held) * foodPriceAt(food, now);
          stock[food.id] = Math.max(0, held - d.cost);
          const fedAt = flags.care ? d.ready : clock;
          d.ready = d.repeats && !hubFeed ? fedAt + Math.floor((food.fillTo - 100) * d.drain / 100) + 1 : Infinity;
          d.fullness = food.fillTo + 100 * (fedAt - now) / d.drain;
          d.deadline = Infinity; // A successful meal restarts care; repeated meals occur as fullness crosses 100.
          meals++;
          served = true;
          if (flags.care || meals === 8) break;
        }
        if (hubFeed || (!served && flags.care)) break;
      }
      return meals;
    }
    meals = planMeals(true);
    if (meals < 8 && flags.shop && user.cash > 0) meals = Math.max(meals, planMeals(false));
  }
  const mods = eventMods(now);
  const trip = flags.expeditions && activeExpedition(ctx, owner);
  const dig = flags.expeditions && listSites(user.ratingHighWater)
    .filter(site => expeditionFeeFor(site.cost, mods.expeditionFee) <= user.cash)
    .sort((a, b) => a.durationMs - b.durationMs)[0];
  const returns: AvailableEgg[] = [];
  function digEgg(arrives: number, site: typeof EXPEDITION_SITES[string]) {
    const fastest = site.eggOdds.reduce((a, b) => RARITY[a.rarity].incubationMs <= RARITY[b.rarity].incubationMs ? a : b);
    return { arrives, rarity: fastest.rarity };
  }
  let next = trip ? Math.max(now, trip.returnsAt) : now;
  if (trip && next < reset) returns.push(digEgg(next, EXPEDITION_SITES[trip.siteId]));
  if (dig) {
    const fee = expeditionFeeFor(dig.cost, mods.expeditionFee);
    let cash = user.cash;
    while (returns.length < 3 && cash >= fee) {
      next += Math.round(dig.durationMs * mods.expeditionMs);
      if (next >= reset) break;
      returns.push(digEgg(next, dig));
      cash -= fee; // Do not depend on an unrolled cash prize for the next dispatch.
    }
  }
  const locks = flags.hatchery || flags.genelab ? locksFor(ctx, owner) : undefined;
  const eggs = flags.hatchery ? ctx.db.select().from(schema.eggs).where(eq(schema.eggs.userId, owner)).all()
    .filter(egg => !locks!.eggs.has(egg.id)) : [];
  const pairings = flags.genelab ? activeBreedings(ctx, owner) : [];
  const lots = park.lots;
  let incubations = 0, hatches = 0;
  if (flags.hatchery) {
    const slots = incubatorSlots(lots);
    const occupied = eggs.filter(e => e.incubationStartedAt !== null).map(e => e.hatchesAt ?? Infinity);
    const owned = eggs.filter(e => e.incubationStartedAt === null).map(e => ({ arrives: now, rarity: e.rarity }));
    const alreadyPaid = [...owned, ...pairings.filter(p => p.readyAt < reset).map(p => ({ arrives: Math.max(now, p.readyAt), rarity: p.rarity }))];
    const fromDigs = eggOpportunities(now, reset, slots, occupied, [...alreadyPaid, ...returns]);
    incubations = fromDigs.started;
    hatches = fromDigs.hatched;
    if (flags.shop) {
      const pending = trip && trip.returnsAt < reset ? returns.slice(0, 1) : [];
      for (const rarity of dailyEggOffers(user.ratingHighWater, now)) {
        const count = Math.min(3, Math.floor(user.cash / eggPriceAt(rarity, now)));
        if (!count) continue;
        const purchases = Array.from({ length: count }, () => ({ arrives: now, rarity }));
        const shopping = eggOpportunities(now, reset, slots, occupied, [...alreadyPaid, ...pending, ...purchases]);
        incubations = Math.max(incubations, shopping.started);
        hatches = Math.max(hatches, shopping.hatched);
      }
    }
  }
  const hasLab = flags.genelab && breedingSlots(lots) > 0;
  const groups = new Map<string, number>();
  let soonestPair = Infinity;
  if (hasLab && pairings.length < breedingSlots(lots)) {
    const cooldowns = breedCooldowns(ctx, owner);
    for (const d of housed) {
      const { rarity, diet } = getSpecies(d.speciesId);
      if (locks!.dinos.has(d.id) || !breedableRarity(rarity) || user.cash < BREED_FEE[rarity]) continue;
      if ((cooldowns.get(d.id) ?? 0) > now || currentHunger(d, now) < BREED_MIN_HUNGER) continue;
      const group = `${diet}:${rarity}`;
      const duration = BREED_MS[rarity] * modProduct(d.traits, 'breedTime') * mods.breedMs;
      const prior = groups.get(group);
      if (prior !== undefined) soonestPair = Math.min(soonestPair, now + Math.round(Math.min(prior, duration)));
      groups.set(group, Math.min(prior ?? Infinity, duration));
    }
  }
  const fought = flags.battles && dinos.length > 0 && ctx.db.select({ id: schema.battleProgress.userId })
    .from(schema.battleProgress).where(eq(schema.battleProgress.userId, owner)).get();
  // The last energy tick must occur while at least one squad member is still available.
  const squadUntil = park.clockDinos.reduce((last, d) => Math.max(last, escapeAt(d) ?? Infinity), now);
  const fightBy = Math.min(reset, squadUntil) - 1;
  const energy = fought && fightBy >= now ? settleEnergy(user.energy, user.energyUpdatedAt, fightBy).energy : 0;
  const attempts = Math.floor(energy / energyCostFor(1, now)); // Opening stage can be replayed.
  const income = flags.park ? incomeOpportunities(park, now, reset - 1) : { total: 0, twice: false };
  return QUESTS.filter(q => {
    switch (q.requirement) {
      case 'feeding': return meals >= Number(q.target);
      case 'expeditions': return returns.length >= Number(q.target);
      case 'hatchery': return (q.stat === 'eggs_incubated' ? incubations : hatches) >= Number(q.target);
      case 'income': return q.stat === 'income_collections'
        ? income.twice : income.total >= incomeTarget;
      case 'battles': return attempts >= Number(q.target);
      case 'trading': return flags.trading && user.parkRating >= TRADE_MIN_RATING;
      case 'genelab':
        if (q.stat === 'breedings_claimed') return pairings.some(p => p.readyAt < reset) || soonestPair < reset;
        if (q.stat === 'splices_done') return hasLab && user.shards >= SPLICE_SHARD_COST && dinos.some(d => !locks!.dinos.has(d.id));
        return Number.isFinite(soonestPair);
      case 'spare-dinosaurs':
        return flags.shop && typeof q.target === 'number' && hasSpareDinosaurs(ctx, owner, q.target);
    }
  });
}
