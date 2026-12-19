import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderPark } from '../src/core/render/client.js';

const workers = vi.hoisted(() => [] as MockWorker[]);
vi.mock('node:worker_threads', () => ({ Worker: class extends EventEmitter {
  sent: number[] = [];
  constructor() { super(); workers.push(this); }
  postMessage({ id }: { id: number }) { this.sent.push(id); }
  terminate = vi.fn(() => new Promise<number>(resolve => this.once('exit', resolve)));
  reply(value: string) {
    this.emit('message', { id: this.sent.at(-1), ok: true, png: Buffer.from(value) });
  }
} }));
interface MockWorker extends EventEmitter {
  sent: number[];
  terminate: () => Promise<number>;
  reply(value: string): void;
}

const request = () => renderPark({} as never);

describe('production render worker lifecycle', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    for (const worker of workers.splice(0)) worker.emit('exit', 0);
    vi.useRealTimers();
  });

  it('lets a slow first preload finish and never serves its late image to a later caller', async () => {
    const first = expect(request()).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(3500);
    await first;
    const w = workers[0];
    expect(w.terminate).not.toHaveBeenCalled();
    await expect(request()).rejects.toThrow();
    expect(w.sent).toHaveLength(1);
    w.reply('private');
    const later = request();
    await vi.advanceTimersByTimeAsync(1);
    w.reply('showcase');
    await expect(later).resolves.toEqual(Buffer.from('showcase'));
    expect(workers).toHaveLength(1);
  });

  it('bounds a first load that never produces a reply', async () => {
    const first = expect(request()).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(33_001);
    await first;
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    await expect(request()).rejects.toThrow('unavailable');
    expect(workers).toHaveLength(1);
  });

  it('waits for exit before replacing a stalled warm worker', async () => {
    const warm = request();
    await vi.advanceTimersByTimeAsync(1);
    const w = workers[0];
    w.reply('warm');
    await warm;
    const stalled = expect(request()).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(3001);
    await stalled;
    expect(w.terminate).toHaveBeenCalledOnce();
    const waiting = expect(request()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(3001);
    await waiting;
    expect(workers).toHaveLength(1);
    w.emit('exit', 1);
    const next = request();
    await vi.advanceTimersByTimeAsync(1);
    workers[1].reply('fresh');
    await expect(next).resolves.toEqual(Buffer.from('fresh'));
  });
});
