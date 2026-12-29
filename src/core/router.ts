import { MessageFlags } from 'discord.js';
import type { Interaction, ChatInputCommandInteraction, ButtonInteraction, StringSelectMenuInteraction, InteractionReplyOptions } from 'discord.js';
import { retirePausedFight } from '../modules/battles/orders.js';
import { ExpiredParkOpening, parkControlKey, retiredDashboardControl } from '../modules/park/control-key.js';
import { eq } from 'drizzle-orm';
import type { Ctx } from './context.js';
import type { ModuleRegistry } from './modules.js';
import { schema } from './db/index.js';
import { deliveryErrorFields, InteractionFailure, logger } from './logger.js';
import { clickedIdIsOnMessage, submittedValuesAreOnMessage } from './components.js';

export interface RouterHooks {
  preDispatch?(ctx: Ctx, userId: string): Ctx | void;
  // Safe to widen to include a select, unlike ComponentDef.execute (see the select branch
  // below): dailyRouterHooks.postDispatch reads i.user.id, i.createdTimestamp, i.deferred, i.replied and
  // i.followUp, all present on every member of this union.
  postDispatch?(
    ctx: Ctx, i: ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction,
    source: { command?: string; prefix?: string; park?: string },
  ): Promise<void>;
}

export async function routeInteraction(
  ctx: Ctx, registry: ModuleRegistry, interaction: Interaction, hooks?: RouterHooks,
): Promise<void> {
  if (interaction.isAutocomplete()) {
    const cmd = registry.findCommand(interaction.commandName);
    try {
      if (cmd?.autocomplete) await cmd.autocomplete(ctx, interaction);
      else await interaction.respond([]);
    } catch (err) {
      logger.debug(interaction.commandName === 'rescue' ? { operation: 'care.rescue', stage: 'autocomplete' } : deliveryErrorFields(err), 'autocomplete failed');
      await interaction.respond([]).catch(() => {});
    }
    return;
  }
  const isCommand = interaction.isChatInputCommand();
  const isButton = interaction.isButton();
  const isSelect = interaction.isStringSelectMenu();
  // A fresh game can reuse old numeric IDs. Trust the source message's
  // Discord timestamp, never the timestamp of today's click on an old card.
  const after = ctx.db.controlsAfterMs;
  if (after !== undefined && (isButton || isSelect || interaction.isMessageComponent?.())) {
    const sent = interaction.message?.createdTimestamp;
    if (!Number.isSafeInteger(sent) || sent <= after || !Number.isSafeInteger(interaction.createdTimestamp)
      || sent > interaction.createdTimestamp) {
      await interaction.reply({
        content: 'This message has expired. Reopen the command to get current buttons and menus.',
        flags: MessageFlags.Ephemeral,
      }).catch(() => logger.warn('Could not acknowledge expired game control'));
      return;
    }
  }
  // A third branch, deliberately, rather than widening the button one: ComponentDef.execute
  // is declared with method syntax, so its parameter is bivariant and widening it would
  // compile clean across all seventeen modules while letting a select reach a handler that
  // only ever parses i.customId. After the cutoff check, anything still unrecognised keeps the historical
  // silent no-op — modals are NOT routed, and neither are the non-string select kinds
  // (user/role/mentionable/channel, Discord component types 5-8): isStringSelectMenu()
  // is false for all of them, so they fall through to this same silent no-op today. "Selects
  // are routed now" means STRING selects only — a future implementer wiring up one of the
  // other kinds needs its own predicate, its own registry namespace, and its own pair of
  // guards, not an assumption that this branch already covers it.
  if (!isCommand && !isButton && !isSelect) return;
  let operation = 'interaction';
  const accountAction = isCommand ? interaction.commandName === 'account' : interaction.customId.startsWith('account:');
  const isClockTool = (isCommand && interaction.commandName === 'admin' && interaction.options.getSubcommand(false) === 'fast-forward')
    || (isButton && interaction.customId.startsWith('admin:time:'));
  const rescueAction = isCommand ? interaction.commandName === 'rescue' : interaction.customId.startsWith('rescuelist:');
  const isReversal = (isCommand && interaction.commandName === 'admin' && interaction.options.getSubcommand(false) === 'reverse')
    || (isButton && /^admin:reverse(:|$)/.test(interaction.customId));
  const isHistory = (isCommand && interaction.commandName === 'admin' && interaction.options.getSubcommand(false) === 'inspect')
    || (isButton && /^admin:history(:|$)/.test(interaction.customId));
  const isReceipt = isButton && /^(admin|hatch):receipts(:|$)/.test(interaction.customId);
  const isLedger = (isCommand && interaction.commandName === 'admin' && interaction.options.getSubcommand(false) === 'ledger')
    || (isButton && /^admin:ledger(:|$)/.test(interaction.customId));
  const duelRecord = isCommand && interaction.commandName === 'duel' && interaction.options.getSubcommand(false) === 'record';
  const privateOperation = duelRecord ? 'duel.record' : isLedger ? 'admin.ledger' : isReceipt ? 'hatch.receipts' : accountAction ? 'account.delete' : isClockTool ? 'admin.fast-forward'
    : isReversal ? 'admin.reverse' : isHistory ? 'admin.history' : undefined;
  const guestClaim = isButton && /^guests:(claim|reward)(:|$)/.test(interaction.customId);
  const guestPurchase = isButton && interaction.customId.startsWith('guests:buy:');
  const bulkFeed = (isCommand && interaction.commandName === 'feed' && interaction.options.getSubcommand(false) === 'all')
    || (isButton && /^(care:bulk|(hub|park|alert):feedall)(:|$)/.test(interaction.customId));
  const foodPurchase = isCommand && interaction.commandName === 'shop' && interaction.options.getSubcommand(false) === 'food';
  const eggPurchase = isCommand
    ? interaction.commandName === 'shop' && interaction.options.getSubcommand(false) === 'egg'
    : isButton && /^(mythic:|shop:(buy|waitbuy)(:|$))/.test(interaction.customId);
  const expeditionAction = isCommand
    ? interaction.commandName === 'expedition'
    : isButton && interaction.customId.startsWith('exp:');
  const eggAction = isButton && /^hatch:(inc|crack)(:|$)/.test(interaction.customId);
  const dailyClaim = isButton && /^daily:claim(:|$)/.test(interaction.customId);
  const splice = isButton && interaction.customId.startsWith('splice:');
  const spliceAction = splice || (isCommand && interaction.commandName === 'splice');
  const breeding = isCommand ? interaction.commandName === 'breed' : isButton && interaction.customId.startsWith('breed:');
  // Match ModuleRegistry.findComponent even for an ID missing its action.
  // No player preparation until the message and the action are validated.
  const buttonPrefix = isButton ? interaction.customId.split(':', 1)[0] : undefined;
  const dashboardCollect = isButton && /^park:collect(:|$)/.test(interaction.customId);
  const reminderAction = buttonPrefix === 'alert' && !bulkFeed;
  const achievementAction = isCommand ? interaction.commandName === 'achievements' : buttonPrefix === 'ach';
  const seasonAction = isCommand ? interaction.commandName === 'season' : buttonPrefix === 'season';
  const sale = isCommand ? interaction.commandName === 'sell' : buttonPrefix === 'sell';
  const rankedResponse = buttonPrefix === 'duel';
  const campaignFight = isCommand
    ? interaction.commandName === 'battle' && interaction.options.getSubcommand(false) === 'fight'
    : isButton && interaction.customId.startsWith('battle:again:');
  // Purchase controls validate the original park and terms before preparing progress.
  const parkPurchase = buttonPrefix === 'replace' || (isButton && /^park:(landmark|construct|upgyes|buildyes|starteryes)(:|$)/.test(interaction.customId));
  const housingAnswer = isButton && /^park:(house|assignyes|assignno)(:|$)/.test(interaction.customId);
  // Only accepted visits prepare progress. Their writer transaction supplies
  // the same park identity for the card and the delayed progress refresh.
  // Match whole menu prefixes like findSelect. Even retired actions must
  // reach the message and value checks before any player preparation.
  const dashboardVisit = isCommand
    ? interaction.commandName === 'build' || interaction.commandName === 'hub' || (interaction.commandName === 'park' && interaction.options.getSubcommand(false) === 'view')
    : isSelect ? /^(replace|park)(:|$)/.test(interaction.customId)
      : isButton && (/^hub:(open|refresh)(:|$)/.test(interaction.customId)
        || /^park:(tab|dinos|buildno|upgno|builddino|assign|assignpick|goto:(roster|landmark|guests|lots))(:|$)/.test(interaction.customId));
  const transactional = dashboardVisit || dashboardCollect || reminderAction || achievementAction || housingAnswer || parkPurchase || campaignFight || rankedResponse || sale || seasonAction || breeding || spliceAction || dailyClaim || guestClaim || guestPurchase || bulkFeed || foodPurchase || eggPurchase || expeditionAction || eggAction;
  const logOperation = dashboardCollect ? 'park.collect' : reminderAction ? 'park.reminder' : achievementAction ? 'achievement' : housingAnswer ? 'park.housing' : rankedResponse ? 'duel.answer' : breeding ? 'genelab.breed' : spliceAction ? 'genelab.splice' : isButton && interaction.customId.startsWith('hatch:') ? 'hatchery' : expeditionAction ? 'expedition' : eggPurchase ? 'egg.buy'
    : bulkFeed ? 'care.feed' : guestClaim ? 'guests.claim' : guestPurchase ? 'guests.buy' : rescueAction ? 'care.rescue'
    : isButton && interaction.customId.startsWith('care:') ? 'care.feed'
    : dailyClaim || (isButton && interaction.customId.startsWith('hubdaily:')) ? 'quest.claim'
    : isButton && interaction.customId.startsWith('hubseason:') ? 'season.claim'
    : isButton && interaction.customId.startsWith('hubtrade:') ? 'trade.paused'
    : isButton && interaction.customId.startsWith('sell:') ? 'shop.sell' : privateOperation;
  try {
    const cmd = isCommand ? registry.findCommand(interaction.commandName) : undefined;
    const comp = isButton ? registry.findComponent(interaction.customId) : undefined;
    const sel = isSelect ? registry.findSelect(interaction.customId) : undefined;
    // Rescue menus and buttons share one owner-bound selection and revision.
    // A rescue receipt may outlive the animal or the whole park. Check ownership before daily hooks.
    const prepareInHandler = transactional || (sel ?? comp)?.prefix === 'rescuelist'
      || (isButton && interaction.customId.startsWith('care:feed:'));
    if (!cmd && !comp && !sel) {
      // Old command registrations and messages may survive a flag change.
      // Never refresh a player or a quest board for an unavailable action.
      const paused = isCommand ? registry.disabledRoute('command', interaction.commandName)
        : registry.disabledRoute(isSelect ? 'select' : 'button', interaction.customId);
      if (paused) {
        if (!isCommand && (!clickedIdIsOnMessage(interaction)
          || (isSelect && !submittedValuesAreOnMessage(interaction)))) {
          await interaction.deferUpdate();
          return;
        }
        if (campaignFight && (isCommand || isButton)) retirePausedFight(ctx, interaction);
        await interaction.reply({ flags: MessageFlags.Ephemeral,
          content: ctx.config.modules.hub && ((isCommand && interaction.commandName === 'daily')
            || (dailyClaim && interaction.customId.split(':')[2] === interaction.user.id))
            ? 'Daily is paused. Open or refresh your private /hub to protect an active streak. For completed quests, choose **Claim dailies** before UTC midnight.'
            : 'This feature is paused. No action was taken.' });
      }
      return;
    }
    // The missing-park check belongs in the creation transaction, even for handlers
    // that await Discord or acquire a writer after this point.
    ctx = { ...ctx, parkRequest: { issuedAt: interaction.createdTimestamp } };
    // Permission to prepare a daily board and the board itself must see
    // the same date, even when the host clock changes during dispatch.
    const boardClock = isCommand && interaction.commandName === 'daily' ? ctx.now : undefined;
    if (boardClock) {
      const openedAt = ctx.now();
      ctx = { ...ctx, now: () => openedAt };
    }
    const canUpdatePlayer = () => {
      if (isCommand) return cmd?.canUpdatePlayer?.(ctx, interaction) ?? true;
      if (isButton && comp?.canUpdatePlayer) {
        return clickedIdIsOnMessage(interaction) && comp.canUpdatePlayer(ctx, interaction);
      }
      return true;
    };
    // Browsing or changing tour consent must not open a park or award daily progress.
    const parkSub = isCommand && interaction.commandName === 'park' ? interaction.options.getSubcommand(false) : null;
    const visitTarget = isCommand && parkSub === 'view' ? interaction.options.getUser('user') : null;
    const tourInteraction = parkSub === 'tour' || parkSub === 'showcase' || (visitTarget && visitTarget.id !== interaction.user.id)
      || (isButton && /^(park:(tour|tourtab|directtab|vtab)|top:(local|global|visit)):/.test(interaction.customId));
    const retired = (isButton || isSelect) && retiredDashboardControl(interaction);
    let updatePlayer = !privateOperation && !tourInteraction && !retired && !prepareInHandler && canUpdatePlayer();
    const preparePlayer = () => {
      ctx.db.update(schema.users).set({ displayName: interaction.user.displayName })
        .where(eq(schema.users.discordId, interaction.user.id)).run();
      try {
        const dispatchCtx = hooks?.preDispatch?.(ctx, interaction.user.id);
        if (dispatchCtx) ctx = dispatchCtx;
      } catch (err) {
        logger.warn(logOperation ? { operation: logOperation, stage: 'preDispatch' } : deliveryErrorFields(err), 'preDispatch hook failed');
      }
    };
    if (updatePlayer) preparePlayer();
    // Pin previews before invoking the handler. Discord may start an edit
    // before execute returns its promise. First-use previews prepare progress
    // during park creation and have no prior park to refresh afterward.
    const parkPreview = isCommand && (parkSub === 'landmark' || interaction.commandName === 'upgrade');
    const bindPost = updatePlayer && hooks?.postDispatch && (parkPreview || cmd?.canUpdatePlayer || comp?.canUpdatePlayer);
    let postPark = bindPost && parkPreview ? parkControlKey(ctx, interaction.user.id) : undefined;
    // A failed identity lookup can suppress optional follow-up, but must
    // never discard the receipt for a successful food order.
    const receiptPark = () => {
      try {
        return parkControlKey(ctx, interaction.user.id);
      } catch {
        logger.warn({ stage: 'postDispatch' }, 'could not identify park for postDispatch');
        return undefined;
      }
    };
    const prepareAction = (at?: number) => {
      const liveClock = ctx.now;
      if (at !== undefined) ctx = { ...ctx, now: () => at };
      preparePlayer();
      // Preparation and debit use one UTC day. After Discord replies, refresh at live time.
      if (at !== undefined) ctx = { ...ctx, now: liveClock };
      postPark = foodPurchase ? receiptPark() : parkControlKey(ctx, interaction.user.id);
      updatePlayer = true;
      return ctx;
    };
    const waitForReply = (response: Promise<void>) => {
      if (bindPost && !parkPreview) postPark = receiptPark();
      return response;
    };
    if (isCommand) {
      if (cmd) {
        operation = cmd.data.name;
        if (transactional) await cmd.execute(ctx, interaction, prepareAction);
        else await waitForReply(cmd.execute(ctx, interaction as ChatInputCommandInteraction));
      }
    } else if (isSelect) {
      if (sel) {
        operation = sel.prefix;
        const s = interaction as StringSelectMenuInteraction;
        // Two guards, enforced centrally by the router — not left to individual select
        // handlers as their only proof. The Lots tab's Build/Upgrade menu
        // (src/modules/park/index.ts), the first select handler to exist, re-implements
        // submittedValuesAreOnMessage as defence in depth, for the same direct-execute-
        // bypass reason its build allowlist is duplicated, but never clickedIdIsOnMessage —
        // that one the router alone proves. Same reasoning, same rejection shape as the
        // button branch below (logger.warn, then deferUpdate, then return — before
        // postDispatch), but each guard gets its own log message so the two rejections are
        // distinguishable in logs; the client sees no difference either way.
        //
        // clickedIdIsOnMessage proves the bot minted THIS MENU on THIS MESSAGE — and
        // nothing whatsoever about s.values, which ride outside the customId on a separate
        // client-supplied channel. It must run FIRST: submittedValuesAreOnMessage reads the
        // menu's own options off the message, so it is only meaningful once the menu itself
        // is known to be the bot's.
        if (!clickedIdIsOnMessage(s)) {
          logger.warn(
            { operation: logOperation ?? operation, stage: 'stale-control' },
            'select id not present on its message',
          );
          await s.deferUpdate();
          return;
        }
        // submittedValuesAreOnMessage proves every submitted value was one the bot actually
        // offered on this menu. A handler still owns any DOMAIN validation beyond that — e.g.
        // that a legal option is still legal for the CURRENT state of a multi-step flow.
        if (!submittedValuesAreOnMessage(s)) {
          logger.warn(
            { operation: logOperation ?? operation, stage: 'unoffered-values' },
            'select values not offered by its message',
          );
          await s.deferUpdate();
          return;
        }
        if (prepareInHandler) await sel.execute(ctx, s, prepareAction);
        else await sel.execute(ctx, s);
      }
    } else {
      if (comp) {
        operation = comp.prefix === 'hubtrade' ? 'trade.paused' : comp.prefix;
        const b = interaction as ButtonInteraction;
        // Every clicked customId must actually be on the message it was clicked from.
        // A component interaction can be emitted straight at the gateway with any
        // custom_id, anchored on any message the client can address, and the dispatch
        // above resolves a handler from the PREFIX alone — nothing binds the message to
        // the module, the id, or the clicker. Message#components is Discord's own record
        // of the buttons the BOT minted, so checking against it is what turns "these
        // segments parse" into "the bot minted exactly this id, on this message". See
        // src/core/components.ts for why exact equality, and why it fails closed.
        //
        // Module-level clickedIdIsOnMessage calls are DEFENCE IN DEPTH from here on: the
        // one at src/modules/duels/index.ts is preempted by this guard in production and
        // stays for callers that invoke comp.execute directly (scripts/test-live.ts, and
        // the S1 regression fixtures in tests/duels.test.ts).
        //
        // This closes CROSS-MESSAGE anchoring only. It does nothing about stale-
        // same-message replay — the class that cost real money on park:landmark:buy —
        // so per-rung, per-page, per-season state in customIds stays mandatory.
        if (!clickedIdIsOnMessage(b)) {
          // Logged before the ack, so a deferUpdate that throws on an expired
          // interaction still leaves the rejection in the log — this warn is the only
          // signal a legitimate flow was rejected in a shape nobody anticipated. Two
          // benign shapes are expected: pager double-clicks and a late battle:skip.
          logger.warn(
            { operation: logOperation ?? (b.customId.startsWith('trade:') ? 'trade.list' : operation), stage: 'stale-control' },
            'component id not present on its message',
          );
          // deferUpdate, never a bare return: a bare return paints "This interaction
          // failed" after 3 seconds on every rejected click, an innocent double-click
          // included. And never a distinct text reply — that is an oracle telling an
          // attacker the GUARD stopped him rather than the handler. Same house idiom as
          // the unknown-action arms in battles/park/dex/ach/alert/top.
          await b.deferUpdate();
          // Returns BEFORE postDispatch, and that is load-bearing: deferUpdate sets
          // i.deferred = true and daily/hooks.ts gates its hint on
          // `!i.deferred && !i.replied`, so falling through would emit a real quest or
          // season followUp for a forged click AND burn the one-shot notifiedAt /
          // hintedRung stamps for a message nobody asked for.
          return;
        }
        if (prepareInHandler) await comp.execute(ctx, b, prepareAction);
        else await waitForReply(comp.execute(ctx, b));
      }
    }
    if (!updatePlayer) return;
    if (boardClock) ctx = { ...ctx, now: boardClock };
    try {
      if ((bindPost || prepareInHandler) && (!postPark || postPark !== parkControlKey(ctx, interaction.user.id))) return;
      const source = isCommand
        ? { command: (interaction as ChatInputCommandInteraction).commandName }
        : { prefix: (interaction as ButtonInteraction | StringSelectMenuInteraction).customId.split(':')[0] };
      await hooks?.postDispatch?.(
        ctx, interaction as ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction, postPark ? { ...source, park: postPark } : source);
    } catch (err) {
      logger.warn(logOperation ? { operation: logOperation, stage: 'postDispatch' } : deliveryErrorFields(err), 'postDispatch hook failed');
    }
  } catch (err) {
    const i = interaction as ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction;
    if (err instanceof ExpiredParkOpening || (err instanceof InteractionFailure && err.cause instanceof ExpiredParkOpening)) {
      const expired = { content: 'That request expired. Run the command again to start a new park.', flags: MessageFlags.Ephemeral as const };
      if (i.deferred || i.replied) await i.followUp(expired).catch(() => {});
      else await i.reply(expired).catch(() => {});
      return;
    }
    let content = accountAction ? 'Open `/account delete` to check your current account status.'
      : duelRecord ? 'Reopen /duel record to check your results.'
      : campaignFight ? 'Check /battle chapters before starting another fight.'
      : rankedResponse ? 'Check /duel record before trying this invitation again.'
      : isReceipt ? 'Reopen the private list to check hatch receipts.'
      : isReversal ? 'Check the original transaction ID in the target player’s /admin ledger with show-all: true before trying another reversal.'
      : isClockTool ? 'Check the park before requesting another clock preview.'
      : breeding ? 'Check /breed status and /eggs before starting another pairing.'
      : splice ? 'Check your balance. Use the same Splice button to retry without paying twice.'
      : dashboardCollect ? 'Check your balance in /park view before collecting again.'
      : reminderAction ? 'Check /park view for your balance. To mute reminders, use /park alerts state:off.'
      : achievementAction ? 'Reopen /achievements to check claimed tiers before trying again.'
      : housingAnswer ? 'Check /dino list before choosing a paddock again.'
      : guestClaim ? 'Reopen /guests claim to check your attendance rewards.'
      : guestPurchase ? 'Check /guests view and your balance before confirming another purchase.'
      : dailyClaim ? 'Reopen /daily to check your daily quest rewards.'
      : logOperation === 'quest.claim' ? 'Reopen /hub to check your daily quest rewards.'
      : logOperation === 'season.claim' ? 'Reopen /hub to check your season rewards.'
      : logOperation === 'trade.paused' ? 'Reopen /hub to check your open trade offers.'
      : rescueAction ? 'Check /dino list and your balance before opening /rescue again.'
      : 'Something went wrong. Check your park and balance before trying again.';
    if (err instanceof InteractionFailure && err.stage === 'confirmation') {
      content = err.operation === 'trade.paused'
        ? 'Your offer was closed. Reopen /hub to check your remaining offers.'
        : err.operation === 'trade.availability'
        ? 'Your listing change was saved. Search for the item in /trade availability to check its status.'
        : 'Your action was saved, but Discord could not confirm it. Check /trade list for pending offers.';
    }
    const payload: InteractionReplyOptions = { content, flags: MessageFlags.Ephemeral };
    if (i.deferred || i.replied) await i.followUp(payload).catch(() => {});
    else await i.reply(payload).catch(() => {});
    logger.error(dashboardCollect || reminderAction || achievementAction || housingAnswer || rankedResponse || breeding || spliceAction || rescueAction || guestClaim || guestPurchase || eggPurchase || expeditionAction || logOperation === 'hatchery' ? { operation: logOperation, stage: 'dispatch' } : privateOperation ? { operation: privateOperation } : { operation, stage: 'dispatch', ...deliveryErrorFields(err) }, 'interaction handling failed');
  }
}
