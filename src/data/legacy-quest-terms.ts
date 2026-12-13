import type { QuestDef } from './quests.js';

// Boards issued through migration 0042 carry only an ID. Retain the last published
// terms here, independently of future changes to the pool for new boards.
const priorRelease: QuestDef[] = [
  {
    id: 'feed_3', stat: 'dinos_fed', target: 3,
    rewards: { cash: 400, shards: 4 },
    description: 'Feed 3 dinos.', requirement: 'feeding',
  },
  {
    id: 'feed_8', stat: 'dinos_fed', target: 8,
    rewards: { cash: 700, shards: 7 },
    description: 'Feed 8 dinos.', requirement: 'feeding',
  },
  {
    id: 'collect_twice', stat: 'income_collections', target: 2,
    rewards: { cash: 400, shards: 4 },
    description: 'Collect park income twice.', requirement: 'income',
  },
  {
    id: 'collect_cash', stat: 'income_collected', target: 'half-day-income',
    rewards: { cash: 600, shards: 6 },
    description: "Collect half a day's worth of income.", requirement: 'income',
  },
  {
    id: 'hatch_1', stat: 'eggs_hatched', target: 1,
    rewards: { cash: 300, shards: 3 },
    description: 'Hatch an egg.', requirement: 'hatchery',
  },
  {
    id: 'hatch_3', stat: 'eggs_hatched', target: 3,
    rewards: { cash: 700, shards: 7 },
    description: 'Hatch 3 eggs.', requirement: 'hatchery',
  },
  {
    id: 'incubate_2', stat: 'eggs_incubated', target: 2,
    rewards: { cash: 400, food: { foodId: 'ferns', qty: 3 } },
    description: 'Incubate 2 eggs.', requirement: 'hatchery',
  },
  {
    id: 'expedition_1', stat: 'expeditions_claimed', target: 1,
    rewards: { cash: 350, food: { foodId: 'fish', qty: 3 } },
    description: 'Claim an expedition reward.', requirement: 'expeditions',
  },
  {
    id: 'expedition_2', stat: 'expeditions_claimed', target: 2,
    rewards: { cash: 650, shards: 7 },
    description: 'Claim 2 expedition rewards.', requirement: 'expeditions',
  },
  {
    id: 'fight_5', stat: 'battles_fought', target: 5,
    rewards: { cash: 500, shards: 5 },
    description: 'Fight 5 battles.', requirement: 'battles',
  },
  {
    id: 'win_1', stat: 'battles_won', target: 1,
    rewards: { cash: 400, shards: 4 },
    description: 'Win a battle.', requirement: 'battles',
  },
  {
    id: 'win_3', stat: 'battles_won', target: 3,
    rewards: { cash: 800, shards: 8 },
    description: 'Win 3 battles.', requirement: 'battles',
  },
  {
    id: 'trade_1', stat: 'trades_completed', target: 1,
    rewards: { cash: 500, shards: 5 },
    description: 'Trade or give a gift that moves assets. Each partner counts once per UTC day.', requirement: 'trading',
  },
  {
    id: 'breed_start', stat: 'breedings_started', target: 1,
    rewards: { cash: 400, shards: 4 },
    description: 'Start a breeding.', requirement: 'genelab',
  },
  {
    id: 'breed_claim', stat: 'breedings_claimed', target: 1,
    rewards: { cash: 500, shards: 5 },
    description: 'Claim a breeding.', requirement: 'genelab',
  },
  {
    id: 'splice_1', stat: 'splices_done', target: 1,
    rewards: { cash: 600, shards: 6 },
    description: 'Splice a trait.', requirement: 'genelab',
  },
  {
    id: 'sell_2', stat: 'dinos_sold', target: 2,
    rewards: { cash: 500 },
    description: 'Sell 2 dinos.', requirement: 'spare-dinosaurs',
  },
];

const byId = new Map(priorRelease.map(def => [def.id, def]));

export function legacyQuestTerms(id: string): QuestDef | undefined {
  const def = byId.get(id);
  return def && structuredClone(def);
}
