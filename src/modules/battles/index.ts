import { randomUUID } from 'node:crypto';
import { SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  type ChatInputCommandInteraction, type ButtonInteraction } from 'discord.js';
import { eq } from 'drizzle-orm';
import type { ModuleManifest } from '../../core/modules.js';
import type { Ctx } from '../../core/context.js';
import { schema } from '../../core/db/index.js';
import { parkControlKey as parkKey } from '../park/control-key.js';
import { getOrCreateUser } from '../park/service.js';
import { settleEscapes } from '../park/escapes.js';
import { getSpecies } from '../../data/species/index.js';
import { battleLevel } from '../../data/battle/stats.js';
import { settleEnergy } from '../../data/battle/energy.js';
import { CAMPAIGN, STAGES, stageUnlocked, chapterUnlocked } from '../../data/battle/chapters/index.js';
import { runFight, loadProgress, energyCostFor, BattleError, type FightOutcome } from './service.js';
import { beginCommand, forgetOffers, offerRematch, takeClick, type Rematch } from './orders.js';
import { fightFrames, chaptersPayload, type FramePayload, type ChaptersView } from './embeds.js';
import { InsufficientFundsError } from '../../core/economy.js';
import { FIGHT_FRAME_DELAY_MS } from '../../data/battle/constants.js';
import { logger } from '../../core/logger.js';
import { privateSource } from '../../core/components.js';
import { deliverReceipt } from '../shop/receipt.js';
import { matches, respondRanked, emptyRow, type AcEntry } from '../../core/autocomplete.js';

// In-process cinematic state (standing single-bot-instance-per-token rule).
// A restart mid-broadcast costs animation frames only: all game state commits
// inside runFight before the first Discord edit.
// Each Skip control names one randomly identified presentation across bot restarts.
interface Presentation {
  userId: string;
  isCurrentPark: () => boolean;
  final: FramePayload;
  skipped: boolean;
  finishing: boolean;
  // Tail of the serialized edit queue for this presentation's message — see queueEdit.
  lock: Promise<unknown>;
}
const presentations = new Map<string, Presentation>();

// The cinematic loop and the Skip handler are two independent writers to the SAME
// message, and `entry.skipped` alone cannot order them: a Skip that lands while a
// beat frame's editReply is already in flight sets the flag too late to stop that
// PATCH, and the two requests then race. Losing that race is not cosmetic — F4
// replaces the message's whole attachment set, so a beat frame landing after it
// restores an embed pointing at attachment://<chapter>-banner.webp that no longer
// exists, i.e. a permanently broken image on the final message.
// Every edit therefore queues behind the previous one and only fires if its guard
// still holds, which makes F4 the last PATCH sent in either interleaving: a Skip
// arriving mid-frame waits for that frame's response before sending F4, and a beat
// frame queued behind an already-sent F4 is dropped instead of sent after it.
// The queue is per presentation and the lock is free during ctx.sleep, so in the
// common case (Skip clicked between frames) the button still answers immediately.
function queueEdit(entry: Presentation, guard: () => boolean, send: () => Promise<unknown>): Promise<boolean> {
  const run = entry.lock.then(async () => {
    if (!entry.isCurrentPark() || !guard()) return false;
    await send();
    return true;
  });
  entry.lock = run.catch(() => {});   // a failed edit must not wedge the queue
  return run;                         // ...but the caller still sees the rejection
}
class PriceIncrease extends BattleError {
  constructor(readonly cost: number) { super('The energy cost increased.'); }
}

// A second connection can reset the park between two synchronous statements.
// Bind the result and validate any prior offer under the same lock as combat.
function commitFight(ctx: Ctx, userId: string, stage: string, dinos: number[],
    request: { issued: number } | { offer: Rematch }, prepareAction?: (at?: number) => Ctx) {
  const result = ctx.db.transaction(() => {
    if ('issued' in request) {
      const refusal = beginCommand(ctx, userId, request.issued);
      if (refusal) return refusal;
    } else if (parkKey(ctx, userId) !== request.offer.park) {
      return new BattleError('That battle expired — start a new one with /battle fight.');
    }
    // Capture the router's progress owner before releasing this lock.
    const at = ctx.now();
    const def = STAGES.get(stage);
    // Let runFight settle escapes before refusing a retired slash stage.
    const cost = def && energyCostFor(def.energyCost, at);
    if ('offer' in request && cost !== undefined && cost > request.offer.cost) return new PriceIncrease(cost);
    const prepared = prepareAction?.(at) ?? ctx;
    let outcome: FightOutcome;
    try {
      outcome = runFight({ ...prepared, now: () => at }, userId, stage, dinos);
    } catch (error) {
      // Preserve normal escape settlement even on a refused squad.
      if (error instanceof BattleError || error instanceof InsufficientFundsError) return error;
      throw error;
    }
    const park = parkKey(ctx, userId);
    if (!park) throw new BattleError('This park is no longer available.');
    if (cost === undefined) throw new Error('Resolved a fight without a stage price');
    return { outcome, park, cost };
  }, { behavior: 'immediate' });
  if (result instanceof BattleError || result instanceof InsufficientFundsError) throw result;
  return result;
}

export function forgetBattleSquads(userId: string): void {
  for (const [pid, entry] of presentations) {
    if (entry.userId === userId) { entry.skipped = true; presentations.delete(pid); }
  }
  forgetOffers(userId);
}

// entry.final (the F4 payload) has two possible send sites: presentFight's own
// closing editReply or the acknowledged Skip handler's editReply, never both.
// discord.js's MessagePayload mutates options.attachments IN PLACE
// on every send (it pushes that send's file descriptors onto whatever array it
// finds there), so if both sites forwarded the same entry.final object, the
// second send to resolve would push onto an array the first send already
// populated, corrupting it with duplicate/stale ids. Never pass entry.final
// straight through — always route it through here, which hands out a fresh,
// unshared attachments array per call so two racing sends can never collide.
function finalPayload(entry: { final: FramePayload }): FramePayload {
  return { ...entry.final, attachments: [] };
}

function skipRow(userId: string, presentationId: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`battle:skip:${userId}:${presentationId}`)
      .setLabel('⏭️ Skip').setStyle(ButtonStyle.Secondary));
}
function againRow(userId: string, stageId: string, offer: Rematch, confirm = false) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`battle:again:${userId}:${stageId}:${offer.key}`)
      .setLabel(`${confirm ? 'Confirm rematch' : '⚔️ Fight again'} · ⚡${offer.cost}`).setStyle(ButtonStyle.Primary));
}

async function presentFight(ctx: Ctx, i: ChatInputCommandInteraction | ButtonInteraction,
    userId: string, outcome: FightOutcome, offer: Rematch): Promise<void> {
  // A rematch reuses this message. A different slash command gets its own.
  const canEdit = () => !offer.used && parkKey(ctx, userId) === offer.park;
  const pid = randomUUID();
  let awaitingFirstFrame = true;
  const closeExpired = async () => {
    if (offer.used || !awaitingFirstFrame || !i.isChatInputCommand()) return;
    // The first frame may already be visible despite a lost acknowledgement.
    const expire = () => i.editReply({
      content: 'This battle expired because your park changed. Reopen /battle chapters.',
      embeds: [], components: [], attachments: [],
    });
    // An identical edit closes the same private placeholder even on an
    // uncertain acknowledgement. Never post a second message or retry combat.
    try { await expire(); }
    catch {
      try { await expire(); }
      catch { logger.warn('Battle expiry receipt unavailable'); }
    }
  };
  try {
    // fightFrames can throw on a data inconsistency (unknown stage/species/food
    // id) — by commit-before-present design runFight already committed every
    // reward before we ever got here, so a throw anywhere in this block is a
    // presentation-layer failure only, never a reason to imply nothing happened.
    const frames = fightFrames(outcome, () => skipRow(userId, pid), userId);
    frames[3].components.push(againRow(userId, outcome.stageId, offer));
    const entry: Presentation = { userId, isCurrentPark: canEdit, final: frames[3], skipped: false, finishing: false, lock: Promise.resolve() };
    presentations.set(pid, entry);
    const unskipped = () => !entry.skipped;
    for (const idx of [0, 1, 2] as const) {
      if (entry.skipped) return;
      const sent = await queueEdit(entry, unskipped, () => i.editReply(idx === 0 ? { ...frames[idx], content: null } : frames[idx]));
      if (!sent) {
        // A deferred slash reply needs a first message even if its park is gone.
        // A component already has a message and must not replace a newer result.
        await closeExpired();
        return;
      }
      awaitingFirstFrame = false;
      if (entry.skipped) return;   // a Skip landed while that frame was in flight
      await ctx.sleep(FIGHT_FRAME_DELAY_MS);
    }
    if (!entry.skipped) {
      entry.finishing = true;
      await queueEdit(entry, unskipped, () => i.editReply(finalPayload(entry)));
    }
  } catch (error) {
    if (!canEdit()) return closeExpired();
    // A rejected edit may have succeeded remotely. Leave that message alone
    // and let deliverReceipt issue a separate private acknowledgement.
    if (presentations.has(pid)) throw error;
    logger.debug('Battle cinematic render failed');
    await i.editReply({
      content: 'The fight already resolved and your rewards were applied — the cinematic replay could not be rendered.',
      embeds: [], components: [], files: [], attachments: [],
    });
  } finally {
    presentations.delete(pid);
  }
}

// Read-only settle for display (previewSell precedent): nothing persisted here.
function chaptersView(ctx: Ctx, userId: string): { view: ChaptersView; frontier: number } | null {
  const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, userId)).get();
  if (!user) return null;
  const progress = loadProgress(ctx, userId);
  const settled = settleEnergy(user.energy, user.energyUpdatedAt, ctx.now());
  const view: ChaptersView = {
    progress, ratingHighWater: user.ratingHighWater,
    energy: settled.energy, energyUpdatedAtMs: settled.updatedAtMs, now: ctx.now(),
  };
  // Frontier = highest unlocked chapter (chapter 1 is always unlocked).
  const frontier = CAMPAIGN.reduce((acc, ch, k) => (chapterUnlocked(ch.id, progress, user.ratingHighWater) ? k : acc), 0);
  return { view, frontier };
}

export const battlesModule: ModuleManifest = {
  name: 'battles',
  commands: [
    { data: new SlashCommandBuilder().setName('battle').setDescription('PvE campaign battles')
        .addSubcommand((s) => s.setName('chapters').setDescription('Browse the campaign'))
        .addSubcommand((s) => s.setName('fight').setDescription('Fight a stage with a squad of 1-3 dinos')
          .addStringOption((o) => o.setName('stage').setDescription('Stage — type to search').setRequired(true).setAutocomplete(true))
          .addIntegerOption((o) => o.setName('dino1').setDescription('Squad slot 1').setRequired(true).setAutocomplete(true))
          .addIntegerOption((o) => o.setName('dino2').setDescription('Squad slot 2').setAutocomplete(true))
          .addIntegerOption((o) => o.setName('dino3').setDescription('Squad slot 3').setAutocomplete(true))),
      // Chapter browsing uses the router's normal park check. Combat prepares under lock.
      canUpdatePlayer: () => true,
      async execute(ctx, i, prepareAction) {
        if (i.options.getSubcommand() === 'chapters') {
          getOrCreateUser(ctx, i.user.id, i.user.displayName);
          const { view, frontier } = chaptersView(ctx, i.user.id)!;   // row exists: just created
          await i.reply({ ...chaptersPayload(i.user.id, frontier, view), flags: MessageFlags.Ephemeral });
          return;
        }
        const stageId = i.options.getString('stage', true);
        const dinoIds = [i.options.getInteger('dino1', true), i.options.getInteger('dino2'), i.options.getInteger('dino3')]
          .filter((d): d is number => d !== null);
        let fight: ReturnType<typeof commitFight>;
        try {
          fight = commitFight(ctx, i.user.id, stageId, dinoIds, { issued: i.createdTimestamp }, prepareAction);
        } catch (e) {
          if (e instanceof BattleError) { await i.reply({ content: e.message, flags: MessageFlags.Ephemeral }); return; }
          if (e instanceof InsufficientFundsError) { await i.reply({ content: 'Not enough resources for that fight.', flags: MessageFlags.Ephemeral }); return; }
          throw e;
        }
        const { park, outcome } = fight;
        const offer = offerRematch(i.user.id, stageId, park, outcome.squad.map(m => m.dinoId), fight.cost);
        await deliverReceipt(i, 'Fight saved. Check /battle chapters before starting another fight.', async () => {
          await i.deferReply({ flags: MessageFlags.Ephemeral });
          await presentFight(ctx, i, i.user.id, outcome, offer);
        });
      },
      async autocomplete(ctx, i) {
        if (i.options.getSubcommand() !== 'fight') { await i.respond([]); return; }
        // Guard the row via direct select — never getOrCreateUser here, and
        // settleEscapes below is only safe once the row is known to exist.
        const user = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, i.user.id)).get();
        if (!user) { await i.respond([]); return; }
        const focused = i.options.getFocused(true);
        const q = String(focused.value);
        if (focused.name === 'stage') {
          const progress = loadProgress(ctx, i.user.id);
          const entries: AcEntry[] = [];
          // Newest chapter first: respondRanked slices at 25 and the campaign now has 35
          // stages, so emission order decides what a player sees on an empty query. Old
          // cleared chapters are the cheapest to recover by typing; the frontier is not.
          // At 35 stages this now drops the two EARLIEST chapters from a fully-unlocked
          // player's empty query, where it used to drop one. Accepted, and compounding —
          // chapter 8 makes it three.
          for (const ch of [...CAMPAIGN].reverse()) {
            if (!chapterUnlocked(ch.id, progress, user.ratingHighWater)) continue;
            ch.stages.forEach((s, k) => {
              if (!matches(q, s.id, s.name, ch.name)) return;
              const open = stageUnlocked(s.id, progress);
              const stars = progress.get(s.id)?.stars ?? 0;
              const pos = s.boss ? 'Boss' : String(k + 1);
              // Unicode only — custom emoji tags render as literal text here.
              const glyphs = stars > 0 ? `${'⭐'.repeat(stars)} ` : '';
              const cost = energyCostFor(s.energyCost, ctx.now());
              entries.push({
                value: s.id, valid: open,
                label: open
                  ? `${glyphs}${ch.name} ${pos} — ${s.name} (⚡${cost})`
                  : `🔒 ${ch.name} ${pos} — ${s.name} (⚡${cost})`,
              });
            });
          }
          await respondRanked(i, entries);
          return;
        }
        settleEscapes(ctx, i.user.id);   // row guaranteed above
        const dinos = ctx.db.select().from(schema.dinos).where(eq(schema.dinos.userId, i.user.id)).all()
          .filter((d) => d.escapedAt === null);   // escaped dinos can't fight — excluded outright
        if (!dinos.length) { await respondRanked(i, [emptyRow('No battle-ready dinos — hatch or /rescue first', 0)]); return; }
        const others = ['dino1', 'dino2', 'dino3'].filter((n) => n !== focused.name);
        const taken = new Set(others.map((n) => Number(i.options.get(n)?.value)).filter((v) => Number.isFinite(v)));
        await respondRanked(i, dinos
          .filter((d) => !taken.has(d.id))
          .map((d) => ({ d, species: getSpecies(d.speciesId) }))
          .filter(({ d, species }) => matches(q, d.id, d.nickname, species.name))
          .map(({ d, species }) => ({
            value: d.id, valid: true,
            label: `Lv.${battleLevel(d.battleXp)} ${d.nickname ?? species.name} (${species.archetype})`,
          })));
      },
    },
  ],
  components: [
    { prefix: 'battle',
      canUpdatePlayer(_ctx, i) {
        const [, action, owner] = i.customId.split(':');
        return action === 'chapter' && owner === i.user.id && privateSource(i);
      },
      async execute(ctx, i, prepareAction) {
        const [, action, ownerId, arg] = i.customId.split(':');
        if (i.user.id !== ownerId) { await i.reply({ content: 'Not your battle.', flags: MessageFlags.Ephemeral }); return; }
        if (!privateSource(i)) {
          await i.reply({ content: 'This battle card expired. Reopen /battle chapters or /battle fight privately.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (action === 'skip') {
          // Acknowledge immediately, before waiting for a slow beat. Only one
          // writer may send the result, even if a second Skip was already issued.
          await i.deferUpdate();
          const entry = presentations.get(arg);
          if (!entry || entry.userId !== i.user.id || entry.finishing || !entry.isCurrentPark()) return;
          entry.finishing = true;
          entry.skipped = true;
          await deliverReceipt(i, 'Fight saved. Check /battle chapters before starting another fight.',
            () => queueEdit(entry, () => true, () => i.editReply(finalPayload(entry))));
        } else if (action === 'again') {
          const squad = takeClick(i);
          if (!squad) { await i.reply({ content: 'That battle expired — start a new one with /battle fight.', flags: MessageFlags.Ephemeral }); return; }
          let fight: ReturnType<typeof commitFight>;
          try {
            fight = commitFight(ctx, i.user.id, arg, squad.dinos, { offer: squad }, prepareAction);
          } catch (e) {
            if (e instanceof PriceIncrease) {
              // Keep the squad and result visible. Only the new price button
              // can confirm. Never reuse the original cheaper authorization.
              squad.used = true;
              const next = offerRematch(i.user.id, arg, squad.park, squad.dinos, e.cost);
              await deliverReceipt(i, 'Energy cost changed. No energy spent. Reopen /battle fight to try again.',
                () => i.update({
                  content: `This rematch now costs ⚡${e.cost} (was ⚡${squad.cost}). No energy spent on this price check. Confirm below to fight.`,
                  components: [againRow(i.user.id, arg, next, true)],
                }));
              return;
            }
            if (e instanceof BattleError) { await i.reply({ content: e.message, flags: MessageFlags.Ephemeral }); return; }
            if (e instanceof InsufficientFundsError) { await i.reply({ content: 'Not enough resources for that fight.', flags: MessageFlags.Ephemeral }); return; }
            throw e;
          }
          squad.used = true;
          const { outcome, cost } = fight;
          const offer = offerRematch(i.user.id, arg, squad.park, squad.dinos, cost);
          await deliverReceipt(i, 'Rematch saved. Check /battle chapters before starting another fight.', async () => {
            await i.deferUpdate();
            await presentFight(ctx, i, i.user.id, outcome, offer);
          });
        } else if (action === 'chapter') {
          const cv = chaptersView(ctx, i.user.id);
          if (!cv) { await i.reply({ content: 'Run /battle chapters first.', flags: MessageFlags.Ephemeral }); return; }
          const idx = Math.min(Math.max(0, Number(arg) || 0), CAMPAIGN.length - 1);
          // attachments: [] clears the previous page's banner before the new one attaches.
          await i.update({ ...chaptersPayload(i.user.id, idx, cv.view), attachments: [] });
        } else {
          // Unknown battle:* action — acknowledge so Discord doesn't surface
          // "This interaction failed" for a stale or forged customId.
          await i.deferUpdate();
        }
      } },
  ],
};
