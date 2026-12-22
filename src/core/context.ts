import type { Db } from './db/index.js';
import type { EconomyService } from './economy.js';
import type { Config } from './config.js';
import type { Scheduler } from './scheduler.js';

export interface Ctx {
  db: Db; economy: EconomyService; config: Config; scheduler: Scheduler;
  // Router-local, never persisted. Keep the original Discord time across waits and clock overrides.
  parkRequest?: { issuedAt: number };
  // Scoped to the authenticated actor. Call before an eligible mutation can advance a counter.
  preparePlayerProgress?(ctx: Ctx, userId: string): void;
  now(): number;        // epoch ms — injected so tests control time
  rng(): number;        // [0,1) — injected so tests are deterministic
  // Awaitable pause for cinematic frame pacing — real setTimeout in src/index.ts,
  // instant-resolve stub in tests (makeCtx) and scripts/test-live.ts so suites never wait.
  sleep(ms: number): Promise<void>;
  // Fire-and-forget player notification (channel→DM fallback). Never throws.
  notify(userId: string, originGuildId: string | null, message: string | { content: string; nonce: string; enforceNonce: true }, maySend?: () => boolean): Promise<void>;
}
