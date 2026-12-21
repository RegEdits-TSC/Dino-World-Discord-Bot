import { parkControlKey } from '../park/control-key.js';
import { MessageFlags } from 'discord.js';
import type { Ctx } from '../../core/context.js';
import { dayKeyUTC } from '../../core/clock.js';
import { logger } from '../../core/logger.js';
import type { RouterHooks } from '../../core/router.js';
import { eq } from 'drizzle-orm';
import { schema } from '../../core/db/index.js';
import { rollDailyQuests, questClockBehind, questProgress } from './service.js';
import { hasNewerSeason } from './keeper.js';
import { rollSeason, stampSeasonBadge, seasonView, stampSeasonHint } from './season.js';

const EXEMPT_COMMANDS = new Set(['daily', 'achievements', 'season', 'hub']);
// `alert` is exempt for the same reason daily/ach/season are: an alert is a DM, where an
// "ephemeral" followUp is just a second visible message — and a quest-complete hint
// immediately after clicking Mute is absurd. `hub` is exempt because the hub card already
// shows the player's claimable quest state; a hint stacked underneath it would say the same
// thing twice and burn the one-shot notifiedAt stamp on a screen where it isn't news. This
// set is prefix-wide, which would have been damaging had the hub been built as a /park view
// tab — exempting `park` would have killed the hint after every park button click — but
// `hub` owns its whole prefix, so there is no collateral here.
const EXEMPT_PREFIXES = new Set(['daily', 'ach', 'alert', 'season', 'hub']);

// Router-level hooks that wire the daily quest board into every command and button
// dispatch. Both preDispatch and postDispatch are called from routeInteraction inside
// their own try/logger.warn (src/core/router.ts) — a throw here must never surface as
// a command error, so this module never needs its own try/catch.
export const dailyRouterHooks: RouterHooks = {
  preDispatch: (ctx, userId) => {
    let preparedDay: string | undefined;
    function preparePlayerProgress(operation: Ctx, ownerId: string) {
      if (ownerId !== userId) return;
      const now = operation.now();
      const day = dayKeyUTC(now);
      if (preparedDay === day) return;
      const atAction = { ...operation, now: () => now };
      if (!rollDailyQuests(atAction, ownerId)) return;
      rollSeason(atAction, ownerId, 'access');
      // A surrounding purchase or park-creation transaction can still roll back.
      if (!operation.db.$client.inTransaction) preparedDay = day;
    }
    try {
      preparePlayerProgress(ctx, userId);
    } catch {
      // Read-only actions can still answer. The park/award path must establish
      // both baselines successfully before allowing progress to advance.
      logger.warn('Could not initialize daily progress before dispatch');
    }
    return { ...ctx, preparePlayerProgress };
  },
  postDispatch: async (ctx, i, source) => {
    // For a receipt bound to a park, exclude resets by other connections
    // between checking that identity and committing the progress writes.
    const refresh = () => {
      if (source.park && parkControlKey(ctx, i.user.id) !== source.park) return false;
      const now = ctx.now();
      const atRefresh = { ...ctx, now: () => now };
      // A refused draw cannot open a season. An existing season still
      // needs its badge check and any outstanding reward hint.
      if (rollDailyQuests(atRefresh, i.user.id)) rollSeason(atRefresh, i.user.id, 'access');
      stampSeasonBadge(atRefresh, i.user.id);
      return atRefresh;
    };
    const current = source.park ? ctx.db.transaction(refresh, { behavior: 'immediate' }) : refresh();
    if (!current) return;
    // No hint about the screen the user is already looking at.
    if (source.command && EXEMPT_COMMANDS.has(source.command)) return;
    if (source.prefix && EXEMPT_PREFIXES.has(source.prefix)) return;
    // The errored path already sent its own message; followUp on an unreplied
    // interaction throws.
    if (!i.deferred && !i.replied) return;
    const crossed = questClockBehind(i.createdTimestamp, current.now()) ? [] : questProgress(current, i.user.id)
      .filter((v) => v.complete && v.row.claimedAt === null && v.row.notifiedAt === null);
    // The season rung hint is one-shot via a stored high-water mark (seasonProgress.
    // hintedRung), the same stamp-after-send discipline as the quest side's notifiedAt —
    // NOT a bare "unlocked && !claimed" existence check. A rung can sit unlocked-and-
    // unclaimed for up to 30 days, and an existence check would re-fire that hint on
    // nearly every dispatch for the whole window; hintedRung remembers the highest rung
    // idx already announced, so only a NEWLY unlocked rung (topReady climbing past it)
    // is worth mentioning again. Claiming a rung never lowers hintedRung — claimSeason
    // doesn't touch this column — so a claim silently retires the hint for that rung
    // without re-arming it; only a further rung unlocking climbs topReady again. A new
    // season's row starts fresh at -1 (the schema default), so the hint re-arms itself
    // once a season rolls over.
    const view = seasonView(current, i.user.id);
    const topReady = view
      ? view.rungs.reduce((top, r) => (r.unlocked && !r.claimed && r.idx > top ? r.idx : top), -1)
      : -1;
    // Match claimSeason and /season. A retained older row can still show
    // points after a rollback, but its rewards are no longer claimable.
    const rungReady = view !== null && topReady > view.hintedRung
      && !hasNewerSeason(current, i.user.id, view.index);
    if (!crossed.length && !rungReady) return;
    // One combined followUp for everything that crossed this action — a single action
    // (e.g. a battle win) can complete two quests, or a quest AND a season rung, at once.
    const lines: string[] = [];
    if (crossed.length) lines.push('🎯 Quest complete — **/daily** to claim!');
    if (rungReady) lines.push('🎖️ Season reward ready — **/season** to claim!');
    const instance = () => parkControlKey(ctx, i.user.id);
    const origin = instance();
    if (origin === undefined || (source.park && origin !== source.park)) return;
    await i.followUp({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
    // Stamped ONLY after the followUp above succeeds: an errored send must leave
    // the hint owed for the next command, never silently consumed. Same discipline as
    // the quest notifiedAt loop right below.
    ctx.db.transaction(() => {
      if (instance() !== origin) return;
      if (rungReady) stampSeasonHint(ctx, i.user.id, view!.index, topReady);
      for (const v of crossed) {
        ctx.db.update(schema.dailyQuests).set({ notifiedAt: ctx.now() })
          .where(eq(schema.dailyQuests.id, v.row.id)).run();
      }
    }, { behavior: 'immediate' });
  },
};
