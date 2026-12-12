import type { Rarity } from '../../data/types.js';
import { RARITY } from '../../data/rarity.js';

export interface AvailableEgg { arrives: number; rarity: Rarity }

// Simulate only the few starts that can count toward a board (the largest target
// is three). Occupied incubators keep their stored finish times. A hatch at the
// exact reset belongs to the following day.
export function eggOpportunities(now: number, reset: number, slots: number, occupied: number[], supply: AvailableEgg[]) {
  const availableAt = occupied.map(t => Math.max(now, t));
  while (availableAt.length < slots) availableAt.push(now);
  let hatched = occupied.filter(t => t < reset).length;
  let started = 0;
  const remaining = supply.filter(e => e.arrives < reset);
  while (remaining.length && started < 3 && slots > 0) {
    availableAt.sort((a, b) => a - b);
    // Legacy parks can temporarily have more eggs incubating than their cap.
    // A new start needs enough finished eggs to get below the current cap.
    const slot = Math.max(0, availableAt.length - slots);
    const free = availableAt[slot];
    if (free >= reset) break;
    let best = 0, finish = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const e = remaining[i];
      const ready = Math.max(free, e.arrives) + RARITY[e.rarity].incubationMs;
      if (ready < finish) { best = i; finish = ready; }
    }
    remaining.splice(best, 1);
    availableAt[slot] = finish;
    started++;
    if (finish < reset) hatched++;
  }
  return { started, hatched };
}
