import { randomUUID } from 'node:crypto';
import type { ButtonInteraction, ChatInputCommandInteraction } from 'discord.js';
import { eq, sql } from 'drizzle-orm';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { privateSource } from '../../core/components.js';
import { BattleError } from './service.js';

// One active rematch for each park and stage. Claim the next key synchronously
// after combat, before an older Discord acknowledgement can arrive out of order.
export interface Rematch { through: number; park: string; dinos: number[]; key: string; used: boolean; cost: number }
const lastSquads = new Map<string, Rematch>();
export function offerRematch(userId: string, stage: string, park: string, dinos: number[], cost: number): Rematch {
  const key = randomUUID().replaceAll('-', '').slice(0, 24);
  const offer = { park, dinos, key, used: false, cost, through: 0 };
  lastSquads.set(`${userId}:${stage}`, offer);
  return offer;
}

// Called inside the same write transaction as combat. Retire even a refused
// request so it cannot spend energy after regeneration or a future hatch.
export function beginCommand(ctx: Ctx, userId: string, issued: number): BattleError | undefined {
  const users = schema.users;
  const park = ctx.db.select({ created: users.createdAt, through: users.fightThrough })
    .from(users).where(eq(users.discordId, userId)).get();
  const valid = Number.isSafeInteger(issued) && issued > 0;
  if (!park) {
    if (valid) {
      const clock = schema.foodOrderClock;
      ctx.db.insert(clock).values({ id: 1, retiredFightAt: issued })
        .onConflictDoUpdate({ target: clock.id, set: { retiredFightAt: issued },
          setWhere: sql`coalesce(${clock.retiredFightAt}, 0) < ${issued}` }).run();
    }
    return new BattleError('Open your park with /park view before fighting.');
  }
  if (!valid || issued <= Math.max(park.created, park.through ?? 0)) {
    return new BattleError('That command is already handled or out of date. Check /battle chapters before starting a new /battle fight.');
  }
  ctx.db.update(users).set({ fightThrough: issued }).where(eq(users.discordId, userId)).run();
}

export function forgetOffers(userId: string) {
  for (const key of lastSquads.keys()) {
    if (key.startsWith(userId + ':')) lastSquads.delete(key);
  }
}

// One offer can survive a gameplay refusal. A second intentional click must
// have a newer issue time. A restart already expires every in-memory offer.
export function takeClick(i: ButtonInteraction): Rematch | undefined {
  const [, action, owner, stage, key] = i.customId.split(':');
  if (action !== 'again' || owner !== i.user.id || !privateSource(i)) return;
  const offer = lastSquads.get(`${owner}:${stage}`);
  const issued = i.createdTimestamp;
  if (!offer || offer.key !== key || offer.used || !Number.isSafeInteger(issued) || issued <= offer.through) return;
  offer.through = issued;
  return offer;
}

// A refusal from the disabled route must not spend energy after re-enable.
export function retirePausedFight(ctx: Ctx, i: ChatInputCommandInteraction | ButtonInteraction): void {
  if (i.isButton()) {
    takeClick(i);
    return;
  }
  ctx.db.transaction(() => {
    beginCommand(ctx, i.user.id, i.createdTimestamp);
  }, { behavior: 'immediate' });
}
