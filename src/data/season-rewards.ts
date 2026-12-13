import type { FoodId } from './foods.js';

export interface SeasonRung {
  points: number;
  rewards: {
    cash?: number; shards?: number;
    food?: { foodId: FoodId; qty: number };
    eggRarity?: 'rare' | 'epic';
  };
}

/**
 * Published opening ladder, retained as the balance-model baseline. Live boards read
 * their dated ladder from SQLite. Migration 0044 preserves these exact opening terms.
 *
 * Totals: 60,000 cash (1.32x a month of daily quests) and 110 shards (24% of the quest
 * shard line). Cash high, shards low, on purpose.
 *
 * The BADGE IS NOT HERE. Crossing SEASON_CAPSTONE grants it outright — rung 8 pays only
 * its cash and shards and forfeits like any other rung.
 */
export const SEASON_RUNGS: readonly SeasonRung[] = [
  { points: 50, rewards: { cash: 3_000 } },
  { points: 125, rewards: { cash: 6_000, food: { foodId: 'royal_greens', qty: 20 } } },
  { points: 225, rewards: { cash: 8_000, shards: 15 } },          // exactly one splice
  { points: 350, rewards: { cash: 10_000, eggRarity: 'rare' } },  // mirrors the 14-day quest chest
  { points: 475, rewards: { cash: 12_000, shards: 25 } },
  { points: 600, rewards: { cash: 12_000, food: { foodId: 'prime_steak', qty: 40 } } },
  { points: 700, rewards: { shards: 30, eggRarity: 'epic' } },    // matches chestFor's 30-day epic
  { points: 800, rewards: { cash: 9_000, shards: 40 } },
];

export const SEASON_CAPSTONE = 800;
