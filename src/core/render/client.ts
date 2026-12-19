import { Worker } from 'node:worker_threads';
import type { ParkSnapshot } from '../../modules/park/snapshot.js';
import type { WorkerReply } from './protocol.js';

export const RENDER_TIMEOUT_MS = 3000;

type Runner = (snapshot: ParkSnapshot, signal?: AbortSignal) => Promise<Buffer>;

// Reject if `p` doesn't settle within `ms`.
export function raceTimeout<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((res, rej) => {
    const t = setTimeout(() => {
      rej(new Error('render timeout'));
      onTimeout?.();
    }, ms);
    p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
  });
}

interface ActiveWorker {
  thread: Worker;
  state: 'cold' | 'warming' | 'ready' | 'retiring';
  grace?: ReturnType<typeof setTimeout>;
}
let worker: ActiveWorker | null = null;
let seq = 0;

// dist: ./worker.js beside this file. dev (tsx): ./worker.ts (may fail to load → graceful fallback).
function workerUrl(): URL {
  return new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url);
}

function retire(active: ActiveWorker) {
  if (active.state === 'retiring') return;
  active.state = 'retiring';
  clearTimeout(active.grace);
  // Only the exit event frees the slot, even if termination is delayed.
  void active.thread.terminate().catch(() => undefined);
}

function getWorker(): Worker {
  if (!worker) {
    const thread = new Worker(workerUrl());
    const current: ActiveWorker = { thread, state: 'cold' };
    thread.once('message', () => {
      clearTimeout(current.grace);
      if (current.state !== 'retiring') current.state = 'ready';
    });
    thread.on('error', () => retire(current));
    thread.once('exit', () => {
      clearTimeout(current.grace);
      if (worker === current) worker = null;
    });
    worker = current;
  }
  if (worker.state === 'warming' || worker.state === 'retiring') throw new Error('render worker unavailable');
  return worker.thread;
}

export interface WorkerLike {
  on(ev: string, fn: (...a: any[]) => void): unknown;
  off(ev: string, fn: (...a: any[]) => void): unknown;
  postMessage(m: unknown): void;
}

export function createRunner(getW: () => WorkerLike): Runner {
  return (snapshot, signal) => new Promise<Buffer>((res, rej) => {
    let w: WorkerLike;
    try { w = getW(); } catch (e) { rej(e instanceof Error ? e : new Error(String(e))); return; }
    const id = ++seq;
    const onMsg = (m: WorkerReply) => {
      if (m.id !== id) return;   // reply for an older, abandoned request — ignore
      cleanup();
      m.ok && m.png ? res(Buffer.from(m.png)) : rej(new Error(m.error ?? 'render failed'));
    };
    const onErr = (e: unknown) => { cleanup(); rej(e instanceof Error ? e : new Error(String(e))); };
    const onExit = () => onErr(new Error('render worker exited'));
    const onAbort = () => {
      onErr(new Error('render timeout'));
      if (!worker || worker.thread !== w) return;
      const current = worker;
      if (current.state === 'cold') {
        // The first reply includes art preload. Give it a bounded grace
        // period to finish without posting more work or keeping the caller.
        current.state = 'warming';
        current.grace = setTimeout(() => retire(current), 30_000);
      } else {
        retire(current);
      }
    };
    function cleanup() {
      w.off('message', onMsg);
      w.off('error', onErr);
      w.off('exit', onExit);
      signal?.removeEventListener('abort', onAbort);
    }
    w.on('message', onMsg);
    w.on('error', onErr);
    w.on('exit', onExit);
    signal?.addEventListener('abort', onAbort, { once: true });
    try { w.postMessage({ id, snapshot }); }
    catch (err) { onErr(err); }
  });
}

const runOnWorker: Runner = createRunner(getWorker);

// A caller has one budget including queue time. An active worker gets a full
// execution budget of its own. Expiring a caller after a long wait must not
// kill a healthy worker that just started drawing.
let chain: Promise<unknown> = Promise.resolve();
export function renderPark(snapshot: ParkSnapshot, run: Runner = runOnWorker, timeoutMs = RENDER_TIMEOUT_MS): Promise<Buffer> {
  const deadline = performance.now() + timeoutMs;
  let expired = false;
  const scheduled = chain.then(() => {
    // Promise callbacks can run before timers due in this event-loop turn.
    if (expired || performance.now() >= deadline) throw new Error('render timeout');
    const controller = new AbortController();
    return raceTimeout(run(snapshot, controller.signal), timeoutMs, () => controller.abort());
  });
  // Keep only the completion signal, never the last owner's PNG.
  chain = scheduled.then(() => undefined, () => undefined);
  return raceTimeout(scheduled.then(png => {
    if (performance.now() >= deadline) throw new Error('render timeout');
    return png;
  }), timeoutMs, () => { expired = true; });
}
