import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import { eq } from 'drizzle-orm';
import { logger } from '../../core/logger.js';
import type { ModuleManifest } from '../../core/modules.js';
import { schema } from '../../core/db/index.js';
import { matches, respondRanked, emptyRow } from '../../core/autocomplete.js';
import { clickedIdIsOnMessage } from '../../core/components.js';
import { getOrCreateUser } from '../park/service.js';
import { settleEscapes } from '../park/escapes.js';
import {
  resolveDuel, duelCardKey, requireDuellable, duelSquad, setDuelSquad, eligibleForDuel, duelRecord, DuelError,
  type DuelSquadMember,
} from './service.js';
import { duelResultPayload, challengePayload, recordPayload, DUEL_PREFIX } from './embeds.js';
import { DUEL_CHALLENGE_TTL_MS } from '../../data/battle/constants.js';

export const duelsModule: ModuleManifest = {
  name: 'duels',
  commands: [
    {
      data: new SlashCommandBuilder().setName('duel').setDescription('Practice against a snapshot or play a ranked live duel')
        .addSubcommand((s) => s.setName('ghost').setDescription("Practice against a squad without changing either player's record or rating")
          .addUserOption((o) => o.setName('opponent').setDescription('Who to duel').setRequired(true)))
        .addSubcommand((s) => s.setName('challenge').setDescription('Challenge another player to a ranked live duel')
          .addUserOption((o) => o.setName('opponent').setDescription('Who to challenge').setRequired(true)))
        .addSubcommand((s) => s.setName('squad').setDescription('Set the squad you field in duels — leave blank to clear')
          .addIntegerOption((o) => o.setName('dino1').setDescription('Squad slot 1').setAutocomplete(true))
          .addIntegerOption((o) => o.setName('dino2').setDescription('Squad slot 2').setAutocomplete(true))
          .addIntegerOption((o) => o.setName('dino3').setDescription('Squad slot 3').setAutocomplete(true)))
        .addSubcommand((s) => s.setName('record').setDescription('Duel rating, record and recent opponents')
          .addUserOption((o) => o.setName('player').setDescription('Whose record — defaults to yours'))),
      async execute(ctx, i) {
        const sub = i.options.getSubcommand();
        const who = sub === 'record' ? i.options.getUser('player') : null;
        const currentPark = !who || who.id === i.user.id ? getOrCreateUser(ctx, i.user.id, i.user.displayName) : null;
        if (sub === 'squad') {
          const ids = ['dino1', 'dino2', 'dino3']
            .map((n) => i.options.getInteger(n))
            .filter((v): v is number => v !== null);
          try {
            const squad = setDuelSquad(ctx, i.user.id, ids);
            await i.reply({
              content: ids.length
                ? `⚔️ Duel squad set: ${squad.map((m) => `Lv.${m.level} ${m.name}`).join(', ')}.`
                : `⚔️ Duel squad cleared — duels now field your top three automatic picks: ${squad.map((m) => m.name).join(', ')}.`,
              flags: MessageFlags.Ephemeral,
            });
          } catch (e) {
            if (e instanceof DuelError) {
              await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
              return;
            }
            throw e;
          }
          return;
        }
        if (sub === 'record') {
          const targetId = who?.id ?? i.user.id;
          try {
            const record = duelRecord(ctx, targetId);
            // The DB row's displayName, not the Discord option's — the same "resolve the
            // shown name from our own stored copy" rule visitPayload follows for /park
            // view user:. The fake-command harness only echoes the raw id as a User
            // option's displayName, so trusting who.displayName would also show the
            // caller's own snowflake instead of the name getOrCreateUser recorded.
            const name = who
              ? ctx.db.select().from(schema.users).where(eq(schema.users.discordId, targetId)).get()!.displayName
                || targetId
              : i.user.displayName;
            await i.reply(recordPayload(name, record));
          } catch (e) {
            if (e instanceof DuelError) {
              await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
              return;
            }
            throw e;
          }
          return;
        }
        if (sub === 'ghost' || sub === 'challenge') {
          const target = i.options.getUser('opponent', true);
          if (target.id === i.user.id) {
            await i.reply({ content: "You can't duel yourself.", flags: MessageFlags.Ephemeral });
            return;
          }
          if (target.bot) {
            await i.reply({ content: 'You cannot duel a bot.', flags: MessageFlags.Ephemeral });
            return;
          }
          // The challenger ran a command, so settling their escapes here is exactly the
          // documented rule. The DEFENDER is never settled — duelSquad evaluates their
          // escapes read-only instead.
          settleEscapes(ctx, i.user.id);
          try {
            if (sub === 'ghost') {
              const outcome = resolveDuel(ctx, i.user.id, target.id, 'ghost');
              try {
                await i.reply(duelResultPayload(outcome));
              } catch {
                // Practice has committed. Never replay it or send another public result.
                logger.warn('Could not confirm public practice result');
                const summary = outcome.result === 'win' ? 'Your squad won.'
                  : outcome.result === 'loss' ? 'Their squad won.' : 'It was a draw.';
                const retry = Math.ceil(outcome.practiceUntil! / 1000);
                const payload = {
                  flags: MessageFlags.Ephemeral as const,
                  content: `Practice finished. ${summary} No ratings or records changed. You can practice against this opponent again <t:${retry}:R>.`,
                };
                try {
                  if (i.deferred || i.replied) await i.followUp(payload);
                  else await i.reply(payload);
                } catch {
                  logger.warn('Could not deliver private practice result');
                }
              }
              return;
            }
            // A challenge stores NOTHING: the squads and both ratings resolve when the
            // button is clicked, which is what makes a 15-minute-old card honest — it
            // fights the squad you have when it lands. These reads only verify the
            // pairing is duellable before a card is posted publicly, so a player with
            // no dinos is told now rather than the ACCEPTING player being told later.
            try {
              duelSquad(ctx, i.user.id);
            } catch (e) {
              // Mirrors resolveDuel: only the "no battle-ready dinos" case is re-phrased
              // for the challenger's own point of view. Anything else — a retired species
              // id, a DB fault — must not be disguised as an empty roster.
              if (!(e instanceof DuelError)) throw e;
              throw new DuelError('You have no battle-ready dinos — hatch or rescue one first.');
            }
            const defender = requireDuellable(ctx, target.id);
            const expiresAtMs = ctx.now() + DUEL_CHALLENGE_TTL_MS;
            await i.reply(challengePayload(
              i.user.id, target.id, i.user.displayName, defender.displayName || target.id, expiresAtMs,
              duelCardKey(currentPark!, defender)));
          } catch (e) {
            if (e instanceof DuelError) {
              await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
              return;
            }
            throw e;
          }
          return;
        }
        // Never the /park dispatch trap: an unrecognised subcommand reports failure
        // rather than silently rendering something plausible.
        await i.reply({ content: 'Unknown /duel subcommand.', flags: MessageFlags.Ephemeral });
      },
      // Provider contract: respond() only, no reply/defer, no getOrCreateUser (no row
      // creation on keystrokes), read-only. settleEscapes is NOT called here — it
      // writes, and duelSquad evaluates escape read-only anyway.
      async autocomplete(ctx, i) {
        if (i.options.getSubcommand() !== 'squad') { await i.respond([]); return; }
        const user = ctx.db.select().from(schema.users)
          .where(eq(schema.users.discordId, i.user.id)).get();
        if (!user) { await i.respond([]); return; }
        const focused = i.options.getFocused(true);
        const q = String(focused.value);
        const others = ['dino1', 'dino2', 'dino3'].filter((n) => n !== focused.name);
        const taken = new Set(others.map((n) => Number(i.options.get(n)?.value)).filter((v) => Number.isFinite(v)));
        let squad: DuelSquadMember[] = [];
        try { squad = eligibleForDuel(ctx, i.user.id); } catch { squad = []; }
        if (!squad.length) { await respondRanked(i, [emptyRow('No battle-ready dinos — hatch or /rescue first', 0)]); return; }
        // Unicode only — a custom emoji tag renders as literal text in autocomplete.
        await respondRanked(i, squad
          .filter((m) => !taken.has(m.dinoId))
          .filter((m) => matches(q, m.dinoId, m.name, m.speciesId))
          .map((m) => ({ value: m.dinoId, valid: true, label: `🦖 #${m.dinoId} Lv.${m.level} ${m.name} (${m.archetype})` })));
      },
    },
  ],
  components: [
    {
      prefix: DUEL_PREFIX,
      async execute(ctx, i) {
        const [, action, challengerId, defenderId, expiresRaw, cardKey = ''] = i.customId.split(':');
        if (action !== 'accept' && action !== 'decline') { await i.deferUpdate(); return; }
        // The id segment names the CHALLENGED player: only they may answer.
        if (i.user.id !== defenderId) {
          await i.reply({ content: 'That challenge is not for you.', flags: MessageFlags.Ephemeral });
          return;
        }
        const expiresAtMs = Number(expiresRaw);
        // Both of the checks below must sit above the decline branch, not just the
        // accept one. A forged `duel:decline:<anyone>:<self>:<future>` used to reach
        // i.update on ANY bot message the attacker could address, blanking its content,
        // embeds and components and replacing them with "Challenge declined by X" —
        // vandalism with no rating change, but vandalism the same guard prevents, since
        // a genuine decline only ever sits on the challenger's own card.
        //
        // challengerId is the segment nothing else validates and resolveDuel mutates
        // THAT player's rating on faith. What proves it is the message's own button
        // set: only a real `/duel challenge a → b` card carries a button whose custom_id
        // is exactly this one, and Message#components is Discord's record, not the
        // client's claim. Binding the segment to Message#interactionMetadata instead —
        // the first attempt at this fix — proved only that the anchoring message came
        // from SOME interaction of the named challenger's, which any public /park view,
        // /duel record or genuine challenge card addressed to a THIRD player satisfies.
        // The router dispatches on the customId prefix alone and never checks the
        // message belongs to this module, so those anchors were all reachable.
        //
        // routeInteraction (src/core/router.ts) now runs this same check for EVERY
        // component before any handler is reached, so in production this branch is
        // unreachable and the reply below never ships. It stays deliberately: callers
        // that invoke comp.execute directly bypass the router entirely — scripts/
        // test-live.ts does, and so do four S1 regression fixtures in
        // tests/duels.test.ts. Those fixtures dispatch via
        // duelsModule.components[0].execute, not through routeInteraction, which is
        // exactly why deleting this call makes them FAIL LOUDLY rather than pass while
        // asserting nothing: "refuses an accept when no message carries that Accept
        // button", "…anchored on the challenger's own unrelated message", "…forged from
        // the challenger's genuine card for a third player", and "refuses a forged
        // decline instead of blanking an unrelated message". It is also the one site
        // where the check is not purely structural: resolveDuel mutates the
        // CHALLENGER's rating off a segment nothing else validates.
        if (!clickedIdIsOnMessage(i)) {
          await i.reply({ content: 'That challenge is no longer valid — run `/duel challenge` again.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (!Number.isFinite(expiresAtMs) || expiresAtMs <= ctx.now()) {
          await i.reply({ content: 'That challenge expired — start a new one with `/duel challenge`.', flags: MessageFlags.Ephemeral });
          return;
        }
        // The anchor is clamped from ABOVE as well as below. The bot only ever mints
        // `mintedAt + TTL`, so a genuine card always satisfies this — but without the
        // clamp expiresAtMs is unbounded upward, and challengeAlreadyResolved derives
        // its replay window's lower edge from it. See that function for why the clamp
        // is what makes the window provably contain the duel it must detect.
        if (expiresAtMs > ctx.now() + DUEL_CHALLENGE_TTL_MS) {
          await i.reply({ content: 'That challenge is no longer valid — run `/duel challenge` again.', flags: MessageFlags.Ephemeral });
          return;
        }
        const instance = (id: string) => ctx.db.select({
          parkInstance: schema.users.parkInstance, duelInstance: schema.users.duelInstance,
        }).from(schema.users)
          .where(eq(schema.users.discordId, id)).get();
        const challenger = instance(challengerId), defender = instance(defenderId);
        if (!challenger || !defender || duelCardKey(challenger, defender) !== cardKey) {
          await i.reply({ content: 'This challenge expired after a park change. Send a fresh challenge.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (action === 'decline') {
          // attachments: [] sheds the challenge card's own duel.webp banner. Without it,
          // discord.js's MessagePayload resolves no `attachments` key at all (there are
          // no `files` here either), and Discord retains the message's EXISTING
          // attachment set on an update that omits the key — leaving the banner hanging
          // as a bare attachment card no embed references, once the embeds are cleared.
          await i.update({ content: `⚔️ Challenge declined by ${i.user.displayName}.`, embeds: [], components: [], attachments: [] });
          return;
        }
        settleEscapes(ctx, i.user.id);   // the accepting player is the one clicking
        try {
          const outcome = resolveDuel(ctx, challengerId, defenderId, 'live', expiresAtMs, cardKey);
          // i.update replaces the challenge card with its own result, so one challenge
          // never accumulates messages.
          await i.update({ ...duelResultPayload(outcome), attachments: [] });
        } catch (e) {
          if (e instanceof DuelError) {
            await i.reply({ content: e.message, flags: MessageFlags.Ephemeral });
            return;
          }
          throw e;
        }
      },
    },
  ],
};
