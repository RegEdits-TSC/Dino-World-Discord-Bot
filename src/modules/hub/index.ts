import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import { privateSource } from '../../core/components.js';
import type { ModuleManifest } from '../../core/modules.js';
import { parkControlKey, retiredDashboardControl } from '../park/control-key.js';
import { currentHubRequest, openParkFromHub, verifyHubOpening } from '../park/service.js';
import { settleEscapes } from '../park/escapes.js';
import { EXPIRED_MEALS, feedFromCard, mealReceiptView } from '../care/service.js';
import { pausedOffersComponent } from './paused-offers.js';
import type { Ctx } from '../../core/context.js';
import { claimPayload } from '../daily/embeds.js';
import { claimQuests, protectPausedHubVisit, reconcileEarlierHubVisit } from '../daily/service.js';
import { claimSeason } from '../daily/season.js';
import { seasonClaimPayload } from '../daily/season-embeds.js';
import { hubView } from './service.js';
import { hubCardPayload } from './embeds.js';

const EXPIRED_OPEN = 'That Hub request has expired. Open `/hub` again.';

type HubSource = 'command' | { action: 'open' | 'refresh'; park: string };

function visitHub(ctx: Ctx, user: { id: string; displayName: string }, issuedAt: number, source: HubSource, prepareAction?: () => Ctx) {
  const opening = source === 'command' || source.action === 'open';
  const visit = ctx.db.transaction(() => {
    // An old shortcut must never initialize a new park, enable food orders
    // or reconcile a paused streak. Keep this check and admission atomic.
    if (source !== 'command' && source.park !== parkControlKey(ctx, user.id)) return null;
    const valid = opening ? openParkFromHub(ctx, user.id, user.displayName, issuedAt) : currentHubRequest(ctx, user.id, issuedAt, false);
    if (valid) prepareAction?.();
    const protectedDay = valid ? protectPausedHubVisit(ctx, user.id, issuedAt) : reconcileEarlierHubVisit(ctx, user.id, issuedAt);
    return valid || protectedDay ? { protectedDay, valid, park: parkControlKey(ctx, user.id) } : null;
  }, { behavior: 'immediate' });
  if (!visit) return null;
  const content = visit.protectedDay ? `Daily is paused. Your quest streak is protected for ${visit.protectedDay} (UTC).` : '';
  const park = visit.park;
  if (!park) return null;
  if (!visit.valid) return { content };
  if (opening) verifyHubOpening(ctx, user.id, park);
  // Verification must follow commit. A reset in that gap retires this visit
  // before settlement, card construction or a delayed progress refresh.
  const settledAt = ctx.db.transaction(() => {
    if (park !== parkControlKey(ctx, user.id)) return;
    const now = ctx.now();
    settleEscapes(ctx, user.id, now);
    return now;
  }, { behavior: 'immediate' });
  if (settledAt === undefined) return null;
  // Let WAL writers proceed during the signal queries. The first read
  // pins this snapshot and rejects any reset since settlement.
  const signals = ctx.db.transaction(() => {
    if (park !== parkControlKey(ctx, user.id)) return;
    return hubView({ ...ctx, now: () => settledAt }, user.id, issuedAt);
  }, { behavior: 'deferred' });
  return signals ? { ...hubCardPayload(signals, user.id, park), content } : null;
}

export const hubModule: ModuleManifest = {
  name: 'hub',
  commands: [
    {
      data: new SlashCommandBuilder().setName('hub')
        .setDescription('What to do now — what is ready, what needs you, what you can claim'),
      async execute(ctx, i, prepareAction) {
        const card = visitHub(ctx, i.user, i.createdTimestamp, 'command', prepareAction);
        if (!card) {
          await i.reply({ content: EXPIRED_OPEN, flags: MessageFlags.Ephemeral });
          return;
        }
        await i.reply({ ...card, flags: MessageFlags.Ephemeral });
      },
    },
  ],
  components: [
    {
      prefix: 'hub',
      canUpdatePlayer: () => false,
      async execute(ctx, i, prepareAction) {
        if (retiredDashboardControl(i)) {
          await i.reply({ content: 'Open /park view for a fresh private dashboard.', flags: MessageFlags.Ephemeral });
          return;
        }
        const [, action, uid, park, ...extra] = i.customId.split(':');
        // Unknown actions are acknowledged before anything else touches the DB.
        if (action !== 'open' && action !== 'refresh' && action !== 'feedall') { await i.deferUpdate(); return; }
        if (i.user.id !== uid) {
          await i.reply({ content: 'Not your hub.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (action === 'feedall') {
          await i.deferUpdate();
          const meal = feedFromCard(ctx, uid, park, prepareAction);
          if (!meal) { await i.followUp({ content: EXPIRED_MEALS, flags: MessageFlags.Ephemeral }); return; }
          const { fed, skipped, report } = meal;
          const msg = fed.length ? `🍖 Fed ${fed.length} dino(s).` : (skipped.length ? 'No housed meals could be served.' : 'No hungry housed dinosaurs.');
          // hubView is called AFTER the feed so the card reflects it — re-rendering from a
          // view read before the write would show the pre-feed state under a line saying
          // the feed happened.
          await i.editReply({
            content: report ? `${msg}\n\n${report}` : msg,
            ...mealReceiptView(ctx, uid, park, () => hubCardPayload(hubView(ctx, uid, i.createdTimestamp), uid, park)),
            attachments: [],
          });
          return;
        }
        if (!park || extra.length || i.component?.disabled || !privateSource(i)) {
          await i.reply({ content: EXPIRED_OPEN, flags: MessageFlags.Ephemeral });
          return;
        }
        const payload = visitHub(ctx, i.user, i.createdTimestamp, { action, park }, prepareAction);
        if (!payload) {
          if (i.deferred) await i.followUp({ content: EXPIRED_OPEN, flags: MessageFlags.Ephemeral });
          else await i.reply({ content: EXPIRED_OPEN, flags: MessageFlags.Ephemeral });
          return;
        }
        if (action === 'open' || !('embeds' in payload)) {
          // A REPLY, never an update: this id is minted on the park card and on the alert
          // DM, and updating would replace the surface the player clicked from.
          await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
          return;
        }
        // content: '' clears a result line an earlier hub:feedall wrote; attachments: []
        // sheds the previous render's uploads.
        await i.update({ ...payload, attachments: [] });
      },
    },
    {
      prefix: 'hubseason',
      canUpdatePlayer: () => false,
      async execute(ctx, i) {
        const [, owner, rawIndex, park, ...extra] = i.customId.split(':');
        const index = Number(rawIndex);
        if (!i.message.flags.has(MessageFlags.Ephemeral) || owner !== i.user.id || !park
          || extra.length || !Number.isSafeInteger(index) || String(index) !== rawIndex) {
          await i.reply({ content: 'Open your private /hub to claim season rewards.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (ctx.config.modules.daily) {
          await i.reply({ content: 'Daily has reopened. Use /season to claim your rewards.', flags: MessageFlags.Ephemeral });
          return;
        }
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const result = claimSeason(ctx, owner, index, park, { existingOnly: true });
        if (!result || !result.claimed.length) {
          await i.editReply({ content: result ? 'You have no season rewards to claim.' : 'This season card expired. Reopen /hub.' });
          return;
        }
        try { await i.editReply(seasonClaimPayload(result)); }
        catch {
          await i.followUp({ content: 'Your season rewards were credited. Reopen /hub to see what remains.', flags: MessageFlags.Ephemeral });
        }
      },
    },
    {
      prefix: 'hubdaily',
      canUpdatePlayer: () => false,
      async execute(ctx, i) {
        const [, owner, day, board, ...extra] = i.customId.split(':');
        if (owner !== i.user.id || !i.message.flags.has(MessageFlags.Ephemeral) || !board || extra.length || !/^\d{4}-\d{2}-\d{2}$/.test(day ?? '')) {
          await i.reply({ content: 'Open your private /hub to claim daily quests.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (ctx.config.modules.daily) {
          await i.reply({ content: 'Daily has reopened. Open /daily for your current board.', flags: MessageFlags.Ephemeral });
          return;
        }
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const result = claimQuests(ctx, owner, { customId: i.customId, clickedAt: i.createdTimestamp });
        if (!result || !result.claimed.length) {
          await i.editReply({ content: result ? 'There are no completed quests left to claim.' : 'This quest card expired. Reopen /hub.' });
          return;
        }
        try { await i.editReply(claimPayload(result, owner)); }
        catch { await i.followUp({ content: 'Your daily quest rewards were credited. Reopen /hub to check your park.', flags: MessageFlags.Ephemeral }); }
      },
    },
    pausedOffersComponent,
  ],
};
