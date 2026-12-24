import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import { PAGE_SIZE } from '../../core/paginate.js';
import { ACHIEVEMENTS } from '../../data/achievements.js';
import { privateSource } from '../../core/components.js';
import type { ModuleManifest } from '../../core/modules.js';
import { getOrCreateUser } from '../park/service.js';
import { settleEscapes } from '../park/escapes.js';
import { openDailyBoard, questClockBehind, claimQuests, claimAchievements } from './service.js';
import { hubPayload, claimPayload, achievementsPayload, claimAllPayload } from './embeds.js';
import { currentRow, rollSeason, seasonView, claimSeason } from './season.js';
import { hasNewerSeason, keeperAvailable, keeperDetails } from './keeper.js';
import { seasonIndexFor } from '../../core/world.js';
import { parkControlKey } from '../park/control-key.js';
import { seasonPayload, seasonClaimPayload } from './season-embeds.js';

export const dailyModule: ModuleManifest = {
  name: 'daily',
  commands: [
    {
      data: new SlashCommandBuilder().setName('daily').setDescription('Your daily quests, streak, and chest'),
      canUpdatePlayer: (ctx, i) => !questClockBehind(i.createdTimestamp, ctx.now()),
      async execute(ctx, i) {
        if (questClockBehind(i.createdTimestamp, ctx.now())) {
          await i.reply({ content: 'The park clock is behind Discord. Reopen /daily when the clock catches up.', flags: MessageFlags.Ephemeral });
          return;
        }
        getOrCreateUser(ctx, i.user.id, i.user.displayName);
        settleEscapes(ctx, i.user.id);
        const board = openDailyBoard(ctx, i.user.id);
        await i.reply({ ...hubPayload(ctx, i.user.id, board), flags: MessageFlags.Ephemeral });
      },
    },
    {
      data: new SlashCommandBuilder().setName('achievements').setDescription('Your lifetime achievement tracks'),
      async execute(ctx, i, prepareAction) {
        const page = ctx.db.transaction(() => {
          const now = ctx.now();
          const at = { ...ctx, now: () => now };
          const opening = !parkControlKey(at, i.user.id);
          getOrCreateUser(at, i.user.id, i.user.displayName);
          const prepared = prepareAction?.(now);
          // A read-only refresh may tolerate unavailable progress. On first
          // use, require both baselines or roll back the park and starter food.
          if (opening && prepared) prepared.preparePlayerProgress?.({ ...prepared, now: () => now }, i.user.id);
          return achievementsPayload(at, i.user.id, 1);
        }, { behavior: 'immediate' });
        await i.reply({ ...page, flags: MessageFlags.Ephemeral });
      },
    },
    {
      data: new SlashCommandBuilder().setName('season').setDescription('Your season track, rewards, and badge'),
      async execute(ctx, i, prepareAction) {
        const card = ctx.db.transaction(() => {
          const now = ctx.now();
          const at = { ...ctx, now: () => now };
          getOrCreateUser(at, i.user.id, i.user.displayName);
          // Bind the refresh to this park, even if the reply is a clock delay.
          prepareAction?.(now);
          if (hasNewerSeason(at, i.user.id, seasonIndexFor(now))) return;
          rollSeason(at, i.user.id, 'access');
          const view = seasonView(at, i.user.id);
          if (view) return { view, park: parkControlKey(at, i.user.id)!, keeper: keeperAvailable(at, view.index) };
        }, { behavior: 'immediate' });
        if (!card) {
          await i.reply({ content: 'The park clock is behind your saved progress. Your rewards are saved. Reopen /season when the clock catches up.', flags: MessageFlags.Ephemeral });
          return;
        }
        await i.reply({ ...seasonPayload(card.view, i.user.id, card.park, card.keeper), flags: MessageFlags.Ephemeral });
      },
    },
  ],
  components: [
    {
      prefix: 'daily',
      canUpdatePlayer: () => false,
      async execute(ctx, i, prepareAction) {
        // The custom id is client-supplied: the owner segment is a plain Discord
        // snowflake string (never parsed to a number), checked directly against
        // the clicker's own id before any read or write happens.
        const [, action, uid] = i.customId.split(':');
        if (action !== 'claim') { await i.deferUpdate(); return; }
        if (i.user.id !== uid) { await i.reply({ content: 'Not your quests.', flags: MessageFlags.Ephemeral }); return; }
        const result = i.message.flags.has(MessageFlags.Ephemeral)
          ? claimQuests(ctx, uid, { customId: i.customId, clickedAt: i.createdTimestamp, prepareAction }) : null;
        if (!result) {
          await i.reply({ content: 'This quest card expired. Reopen /daily for your current board.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (!result.claimed.length) {
          await i.reply({ content: 'Nothing to claim — quests reset at UTC midnight.', flags: MessageFlags.Ephemeral });
          return;
        }
        await i.reply({ ...claimPayload(result, i.user.id), flags: MessageFlags.Ephemeral });
      },
    },
    {
      prefix: 'ach',
      canUpdatePlayer: () => false,
      async execute(ctx, i, prepareAction) {
        const [, action, uid, key, pageStr, extra] = i.customId.split(':');
        if (!['page', 'claimall', 'browse', 'redeem'].includes(action)) { await i.deferUpdate(); return; }
        if (i.user.id !== uid) { await i.reply({ content: 'Not your achievements.', flags: MessageFlags.Ephemeral }); return; }
        const expired = { content: 'This achievement card expired. Reopen /achievements.', flags: MessageFlags.Ephemeral } as const;
        if (i.component?.disabled) { await i.reply(expired); return; }
        // Unkeyed legacy pages cannot issue fresh controls for a replacement park.
        if (action === 'browse') {
          const number = Number(pageStr);
          const page = ctx.db.transaction(() => {
            if (!key || extra !== undefined || !Number.isSafeInteger(number) || number < 1
              || number > Math.ceil(ACHIEVEMENTS.length / PAGE_SIZE) || String(number) !== pageStr
              || key !== parkControlKey(ctx, uid)) return;
            prepareAction?.(ctx.now());
            return achievementsPayload(ctx, uid, number);
          }, { behavior: 'immediate' });
          if (!page) await i.reply(expired);
          else if (privateSource(i)) await i.update({ ...page, attachments: [] });
          else await i.reply({ ...page, flags: MessageFlags.Ephemeral });
          return;
        }
        const result = action === 'redeem' && privateSource(i)
          ? claimAchievements(ctx, uid, { customId: i.customId, prepareAction }) : null;
        if (!result) { await i.reply(expired); return; }
        if (!result.claimed.length) {
          await i.reply({ content: 'Nothing to claim yet.', flags: MessageFlags.Ephemeral });
          return;
        }
        await i.reply({ ...claimAllPayload(result), flags: MessageFlags.Ephemeral });
      },
    },
    {
      prefix: 'season',
      async execute(ctx, i, prepareAction) {
        // Same owner-lock discipline as 'daily' and 'ach', plus a season check: the
        // customId carries the season it was minted for, and a card left open across a
        // rollover must not pay this season's rungs against last season's ladder.
        const [, action, uid, indexStr, park] = i.customId.split(':');
        if (action !== 'claim' && action !== 'keeper') { await i.deferUpdate(); return; }
        if (i.user.id !== uid) { await i.reply({ content: 'Not your season track.', flags: MessageFlags.Ephemeral }); return; }
        const offered = Number(indexStr);
        const currentSeason = seasonIndexFor(ctx.now());
        if (offered !== currentSeason) {
          const content = offered > currentSeason
            ? 'The park clock is earlier than this card. Open /season to check its status.'
            : 'That season has ended — run **/season** for the current one.';
          await i.reply({ content, flags: MessageFlags.Ephemeral });
          return;
        }
        if (action === 'keeper') {
          const row = currentRow(ctx, uid);
          const valid = park && parkControlKey(ctx, uid) === park && keeperAvailable(ctx, offered)
            && row?.seasonIndex === offered && !hasNewerSeason(ctx, uid, offered);
          await i.reply({ content: valid && row ? keeperDetails(ctx, row) : 'This keeper card expired. Open /season again.',
            flags: MessageFlags.Ephemeral });
          return;
        }
        if (!park || parkControlKey(ctx, uid) !== park) {
          await i.reply({ content: 'This season card expired. Open /season for your current park.', flags: MessageFlags.Ephemeral });
          return;
        }
        const result = claimSeason(ctx, i.user.id, offered, park, { prepareAction });
        if (!result) {
          await i.reply({ content: 'This reward card is no longer current. Open /season to check your park’s season status.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (!result.claimed.length) {
          await i.reply({ content: 'Nothing to claim yet — keep playing.', flags: MessageFlags.Ephemeral });
          return;
        }
        await i.reply({ ...seasonClaimPayload(result), flags: MessageFlags.Ephemeral });
      },
    },
  ],
};
