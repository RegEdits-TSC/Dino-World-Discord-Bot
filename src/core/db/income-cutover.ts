import { eq, isNotNull } from 'drizzle-orm';
import type { Db } from './index.js';
import { users } from './schema.js';
import { accruedIncome } from '../clock.js';
import { capHours, facilityBonusPct, toClockDinos } from '../../modules/park/clock-state.js';

/** SQL migration 0024 stamps the same instant on every pre-existing park.
 * Finish before serving players. A failed startup can safely repeat the whole transaction. */
export function preserveLegacyIncome(db: Db): void {
  db.transaction(() => {
    const existing = db.select({ id: users.discordId, cutover: users.legacyIncomeUntil })
      .from(users).where(isNotNull(users.legacyIncomeUntil)).all();
    for (const { id, cutover } of existing) {
      if (cutover === null) continue;
      const { user, clockDinos, lots } = toClockDinos({ db }, id);
      const quote = accruedIncome(clockDinos, facilityBonusPct(lots), capHours(lots), user.lastCollectAt, cutover);
      db.update(users).set({
        pendingParkCash: quote, incomeSettledAt: Math.max(user.lastCollectAt, cutover), legacyIncomeUntil: null,
      }).where(eq(users.discordId, id)).run();
    }
  }, { behavior: 'immediate' });
}
