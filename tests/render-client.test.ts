import { describe, it, expect, vi } from 'vitest';
import { raceTimeout, renderPark } from '../src/core/render/client.js';
import type { ParkSnapshot } from '../src/modules/park/snapshot.js';

const snap = {} as unknown as ParkSnapshot;   // renderPark passes it straight to `run`

describe('raceTimeout', () => {
  it('resolves when the promise beats the timeout', async () => {
    await expect(raceTimeout(Promise.resolve(42), 1000)).resolves.toBe(42);
  });
  it('rejects when the timeout wins', async () => {
    await expect(raceTimeout(new Promise<number>(() => {}), 10)).rejects.toThrow(/timeout/);
  });
});

describe('renderPark (injected runner)', () => {
  const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  it('expires a burst from arrival, skips abandoned jobs and recovers', async () => {
    vi.useFakeTimers();
    try {
      const hung = vi.fn(() => new Promise<Buffer>(() => {}));
      const results = Promise.allSettled(Array.from({ length: 100 }, () => renderPark(snap, hung, 100)));
      await vi.advanceTimersByTimeAsync(100);
      expect(hung).toHaveBeenCalledTimes(1);
      expect((await results).filter(r => r.status === 'rejected')).toHaveLength(100);
      await expect(renderPark(snap, async () => buf)).resolves.toBe(buf);
    } finally { vi.useRealTimers(); }
  });

  it('expires a short wait independently without letting later work overtake the active job', async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const first = renderPark(snap, async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 70));
        order.push('first');
        return buf;
      }, 100);
      const expired = renderPark(snap, async () => { order.push('expired'); return buf; }, 10)
        .catch(() => { order.push('timeout'); });
      const last = renderPark(snap, async () => { order.push('last'); return buf; }, 100);
      await vi.advanceTimersByTimeAsync(10);
      expect(order).toEqual(['timeout']);
      await vi.advanceTimersByTimeAsync(60);
      await Promise.all([first, expired, last]);
      expect(order).toEqual(['timeout', 'first', 'last']);
    } finally { vi.useRealTimers(); }
  });

  it('discards a late result without restarting a healthy worker after a long wait', async () => {
    vi.useFakeTimers();
    try {
      const first = renderPark(snap, async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 90));
        return buf;
      }, 100);
      const abort = vi.fn();
      const late = renderPark(snap, async (_, signal) => {
        signal!.addEventListener('abort', abort);
        await new Promise<void>(resolve => setTimeout(resolve, 20));
        return buf;
      }, 100);
      const rejected = expect(late).rejects.toThrow('timeout');
      const next = vi.fn(async () => buf);
      const last = renderPark(snap, next, 200);
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      expect(abort).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10);
      await Promise.all([first, last]);
      expect(next).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('returns the runner buffer', async () => {
    await expect(renderPark(snap, async () => buf, 1000)).resolves.toBe(buf);
  });
  it('rejects when the runner errors (caller will fall back to text)', async () => {
    await expect(renderPark(snap, async () => { throw new Error('boom'); }, 1000)).rejects.toThrow('boom');
  });
  it('rejects when the runner exceeds the timeout', async () => {
    await expect(renderPark(snap, () => new Promise<Buffer>(() => {}), 10)).rejects.toThrow(/timeout/);
  });
});
