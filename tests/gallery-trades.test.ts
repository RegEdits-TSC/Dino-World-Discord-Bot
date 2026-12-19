import { expect, it } from 'vitest';
import { MessageFlags } from 'discord.js';
import { makeTradeGallery } from '../scripts/gallery-trades.js';
import { schema } from '../src/core/db/index.js';
import { liveRatings } from '../src/modules/park/rating.js';
import { TRADE_MIN_RATING } from '../src/data/trade.js';

it('renders all trade gallery steps with current four-star parks and accepts only the cash offer', async () => {
  const gallery = makeTradeGallery(1_797_687_300_000);
  const { db } = gallery.ctx;
  try {
    const scores = liveRatings(gallery.ctx);
    expect(scores.size).toBe(2);
    for (const score of scores.values()) expect(score).toBeGreaterThanOrEqual(TRADE_MIN_RATING);
    const list = await gallery.list();
    expect(JSON.stringify(list.replies)).toContain('Pending trades');
    await expect(gallery.accept()).rejects.toThrow('cash offer');
    const sent = await gallery.offer();
    const accepted = await gallery.accept();
    for (const i of [list, sent, accepted]) {
      expect(i.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, embeds: expect.any(Array) });
    }
    expect(db.select().from(schema.trades).orderBy(schema.trades.id).all()).toMatchObject([
      { status: 'pending', offer: { dinoIds: [expect.any(Number)] } },
      { status: 'accepted', offer: { cash: 250 }, request: { cash: 100 } },
    ]);
  } finally {
    db.$client.close();
  }
});
