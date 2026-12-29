import { expect, it } from 'vitest';
import { galleryCollect, galleryDaily, galleryPrestige } from '../scripts/gallery-controls.js';
import { track } from '../src/core/stats.js';
import { questProgress } from '../src/modules/daily/service.js';
import { rollSeason, stampSeasonBadge } from '../src/modules/daily/season.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { makeCtx } from './harness.js';

it('uses a real private quest card on the gallery clock and rejects expired receipts', async () => {
  const ctx = makeCtx({ nowMs: Date.UTC(2027, 1, 1) });
  try {
    const user = 'live-p1';
    getOrCreateUser(ctx, user, 'Keeper');
    const { board, claim } = await galleryDaily(ctx, user);
    expect(board.replies).toHaveLength(1);
    expect(ctx.config.modules).toEqual({});
    await claim();
    expect(questProgress(ctx, user).filter(q => q.row.claimedAt !== null)).toHaveLength(1);
    await expect(claim()).rejects.toThrow('Missing gallery result');
    ctx.setNow(ctx.now() + 86_400_000);
    const next = await galleryDaily(ctx, user);
    const ready = () => questProgress(ctx, user).filter(q => q.complete && q.row.claimedAt === null);
    expect(ready()).toHaveLength(1);
    await expect(claim()).rejects.toThrow('Missing gallery result');
    expect(ready()).toHaveLength(1);
    await next.claim();
    expect(ready()).toHaveLength(0);
    expect(questProgress(ctx, user).filter(q => q.row.claimedAt !== null)).toHaveLength(1);
  } finally { ctx.db.$client.close(); }
});

it('requires an income receipt and the owner’s actual season badge on Prestige', async () => {
  const ctx = makeCtx({ nowMs: Date.UTC(2027, 1, 1) });
  try {
    const user = 'live-p6';
    getOrCreateUser(ctx, user, 'SeasonRunner');
    expect((await galleryCollect(ctx, user)).replies).toHaveLength(1);
    await expect(galleryPrestige(ctx, user)).rejects.toThrow('Missing season badge');
    rollSeason(ctx, user);
    track(ctx, user, 'eggs_hatched', 70);
    track(ctx, user, 'dinos_fed', 300);
    track(ctx, user, 'dinos_sold', 35);
    track(ctx, user, 'battles_fought', 1000);
    track(ctx, user, 'expeditions_claimed', 60);
    expect(stampSeasonBadge(ctx, user)).toBe(true);
    expect((await galleryPrestige(ctx, user)).replies).toHaveLength(1);
  } finally { ctx.db.$client.close(); }
});
