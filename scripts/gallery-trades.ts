import { schema } from '../src/core/db/index.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { tradingModule } from '../src/modules/trading/index.js';
import { createTrade, listTrades } from '../src/modules/trading/service.js';
import { fakeCommand, makeCtx } from '../tests/harness.js';
import { seedTradePark } from '../tests/trade-park.js';

// Keep the trading examples independent of the gallery's park map, battle
// squad and care sweep. Both parties need real four-star grounds.
export function makeTradeGallery(nowMs: number) {
  const ctx = makeCtx({ nowMs });
  const sender = 'gallery-sender', recipient = 'gallery-recipient';
  for (const user of [sender, recipient]) {
    getOrCreateUser(ctx, user, user);
    seedTradePark(ctx, user);
    ctx.economy.apply(user, { cash: 2000 }, 'gallery', nowMs);
  }
  const spare = ctx.db.insert(schema.dinos).values({
    userId: sender, speciesId: 'velociraptor', lastFedAt: nowMs, hatchedAt: nowMs,
  }).returning().get();
  const original = createTrade(ctx, sender, recipient,
    { dinoIds: [spare.id], eggIds: [], cash: 0, foods: {} },
    { dinoIds: [], eggIds: [], cash: 1000, foods: {} });
  const command = tradingModule.commands.find(c => c.data.name === 'trade')!;
  async function run(user: string, sub: string, options: Record<string, string | number> = {}) {
    const i = fakeCommand({ name: 'trade', sub, user, options });
    await command.execute(ctx, i.asChatInput());
    return i;
  }
  return {
    ctx,
    list: () => run(sender, 'list'),
    offer: () => run(sender, 'offer', { user: recipient, 'give-cash': 250, 'want-cash': 100 }),
    accept: async () => {
      const offer = listTrades(ctx, recipient).find(t => t.id !== original.id);
      if (!offer) throw new Error('The gallery cash offer was not created.');
      return run(recipient, 'accept', { id: offer.id });
    },
  };
}
