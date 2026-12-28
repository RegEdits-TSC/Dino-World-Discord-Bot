import { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import type { AttachmentBuilder } from 'discord.js';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import type { ModuleManifest } from '../../core/modules.js';
import { schema } from '../../core/db/index.js';
import { displayScores, type Metric, type Scope } from './service.js';
import { assetImage, attach } from '../../core/images.js';
import { formatParkRating } from '../../data/progression.js';
import { emojiTag } from '../../core/emojis.js';
import { currentMemberJoins } from './membership.js';
import { openShowcase, renderShowcaseMap, showcaseGrant, sharedSinceJoin, SHOWCASE_UNAVAILABLE, verifyVisit, visitPayload } from '../park/visit.js';
import type { Ctx } from '../../core/context.js';

// Never call emojiTag at module scope — the app-emoji map loads after the
// client is ready, so a module-level constant would freeze the unicode
// fallback forever. Compute the label per call instead.
function metricLabel(metric: Metric): string {
  return {
    rating: `${emojiTag('dw_star')} Rating`,
    cash: `${emojiTag('dw_cash')} Cash`,
    collection: '🦕 Collection',
    legacy: '🏛️ Legacy',
    stars: '⭐ Battle Stars',
    duels: '⚔️ Duel Rating',
    season: '🎖️ Season',
    attendance: '🎡 Attendance',
  }[metric];
}
function formatValue(metric: Metric, value: number): string {
  return metric === 'rating' ? formatParkRating(value) : value.toLocaleString();
}

// Up to five Visit buttons, one per top row — discovery starts from the board you are
// already reading. Discord allows five buttons per action row and the board shows ten.
// Unlike pageRow these carry NO viewer id: the message is public and the path is
// read-only. A local Visit also carries the guild where the player joined.
// No setEmoji anywhere here — a tag that resolves to '' throws rather than degrading.
function visitGrants(ctx: Ctx, rows: Array<{ userId: string }>, guildId: string | null) {
  if (!guildId || !rows.length || !ctx.config.modules.park) return [];
  const shares = schema.parkTourShares;
  return ctx.db.select({ userId: shares.userId, grantId: shares.grantId }).from(shares)
    .where(and(eq(shares.guildId, guildId), inArray(shares.userId, rows.map(r => r.userId)))).all();
}

function visitRow(rows: Array<{ userId: string }>, guildId: string | null, scope: Scope, shared: Set<string>) {
  const buttons = rows.flatMap((r, idx) => shared.has(r.userId) ? [
    new ButtonBuilder().setCustomId(`top:${scope === 'server' ? 'local' : 'global'}:${guildId}:${r.userId}`)
      .setLabel(`Visit #${idx + 1}`).setStyle(ButtonStyle.Secondary),
  ] : []).slice(0, 5);
  return buttons.length ? new ActionRowBuilder<ButtonBuilder>().addComponents(buttons) : null;
}

export const leaderboardsModule: ModuleManifest = {
  name: 'leaderboards',
  commands: [
    { data: new SlashCommandBuilder().setName('top').setDescription('Leaderboards')
        .addStringOption((o) => o.setName('metric').setDescription('Rank by').setRequired(true)
          .addChoices(
            { name: 'rating', value: 'rating' },
            { name: 'cash', value: 'cash' },
            { name: 'collection', value: 'collection' },
            { name: 'legacy', value: 'legacy' },
            { name: 'stars', value: 'stars' },
            { name: 'duels', value: 'duels' },
            { name: 'season', value: 'season' },
            { name: 'attendance', value: 'attendance' },
          ))
        .addStringOption((o) => o.setName('scope').setDescription('server or global')
          .addChoices({ name: 'server', value: 'server' }, { name: 'global', value: 'global' })),
      canUpdatePlayer: () => false,
      async execute(ctx, i) {
        const metric = i.options.getString('metric', true) as Metric;
        const scope = (i.options.getString('scope') as Scope | null) ?? (i.guildId ? 'server' : 'global');
        const deadline = performance.now() + 10_000;
        let verified = new Map<string, number>();
        let unavailable = false;
        let multipleBatches = false;
        if (scope === 'server' && i.guildId) {
          const candidates = ctx.db.select({ id: schema.leaderboardMembers.userId, joined: schema.leaderboardMembers.discordJoinedAt }).from(schema.leaderboardMembers)
            .where(and(eq(schema.leaderboardMembers.guildId, i.guildId), isNotNull(schema.leaderboardMembers.discordJoinedAt))).all();
          if (candidates.length) {
            multipleBatches = candidates.length > 100;
            await i.deferReply();
            if (i.guild?.id === i.guildId) {
              const absent = new Set<string>();
              try {
                verified = await currentMemberJoins(i.guild, candidates.map(member => member.id), deadline, absent);
                unavailable = candidates.some(row => !verified.has(row.id) && !absent.has(row.id));
                const stale = candidates.filter(row => absent.has(row.id) || (verified.has(row.id) && verified.get(row.id) !== row.joined));
                if (stale.length) {
                  const guildId = i.guild.id;
                  ctx.db.transaction(tx => {
                    for (const row of stale) {
                      tx.update(schema.leaderboardMembers).set({ discordJoinedAt: null }).where(and(eq(schema.leaderboardMembers.guildId, guildId),
                        eq(schema.leaderboardMembers.userId, row.id), eq(schema.leaderboardMembers.discordJoinedAt, row.joined!))).run();
                    }
                  });
                }
              }
              catch { unavailable = true; }
            } else { unavailable = true; }
          }
        }
        // The global rating calculation reads every park, even in DMs with no Visit buttons.
        if (scope === 'global' && metric === 'rating') await i.deferReply();
        let scores = unavailable ? [] : displayScores(ctx, metric, scope, i.guildId, verified);
        if (multipleBatches && scores.length && i.guild) {
          const visible = scores.slice(0, 10).map(row => row.userId);
          if (!visible.includes(i.user.id) && scores.some(row => row.userId === i.user.id)) visible.push(i.user.id);
          try {
            const latest = await currentMemberJoins(i.guild, visible, deadline);
            unavailable = visible.some(id => latest.get(id) !== verified.get(id));
            // A Leave can also arrive while this final Discord request is pending.
            const optIns = ctx.db.select().from(schema.leaderboardMembers)
              .where(and(eq(schema.leaderboardMembers.guildId, i.guild.id), inArray(schema.leaderboardMembers.userId, visible))).all();
            const stillListed = new Map(optIns.map(row => [row.userId, row.discordJoinedAt]));
            unavailable ||= visible.some(id => stillListed.get(id) !== verified.get(id));
          } catch { unavailable = true; }
          if (unavailable) scores = [];
        }
        if (scope === 'global' && i.guild && i.guild.id === i.guildId) {
          const candidates = visitGrants(ctx, scores.slice(0, 10), i.guildId);
          if (candidates.length) {
            if (!i.deferred) await i.deferReply();
            try { verified = await currentMemberJoins(i.guild, candidates.map(g => g.userId), deadline); }
            catch { /* Scores remain visible when Discord cannot verify Visit buttons. */ }
            // An account can be renamed or deleted during the Discord lookup.
            scores = displayScores(ctx, metric, scope, i.guildId, verified);
          }
        }
        const rows = scores.slice(0, 10);
        const body = rows.length
          ? rows.map((r, idx) => `**${idx + 1}.** ${r.displayName} — ${formatValue(metric, r.value)}`).join('\n')
          : unavailable ? 'Discord could not verify the server rankings. Try /top again.'
          : scope === 'server' && i.guildId ? 'No parks are listed yet. Choose Join server rankings to show yours here.' : 'No players yet.';
        const embed = new EmbedBuilder()
          .setTitle(`🏆 Top ${metricLabel(metric)} — ${scope}`)
          .setDescription(body).setColor(0xf1c40f);
        const myIndex = scores.findIndex(row => row.userId === i.user.id);
        if (myIndex >= rows.length) {
          const value = formatValue(metric, scores[myIndex].value);
          embed.setFooter({ text: multipleBatches ? `Your score: ${value} · outside the top 10` : `Your rank: #${myIndex + 1} — ${value}` });
        }
        const grants = visitGrants(ctx, rows, i.guildId);
        const shared = new Set(grants.filter(g => sharedSinceJoin(g.grantId, verified.get(g.userId))).map(g => g.userId));
        const visits = visitRow(rows, i.guildId, scope, shared);
        const payload: {
          embeds: EmbedBuilder[];
          components: ActionRowBuilder<ButtonBuilder>[];
          files?: AttachmentBuilder[];
        } = { embeds: [embed], components: visits ? [visits] : [] };
        if (scope === 'server' && i.guildId) {
          payload.components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId(`top:join:${i.guildId}`).setLabel('Join server rankings').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId(`top:leave:${i.guildId}`).setLabel('Leave server rankings').setStyle(ButtonStyle.Secondary),
          ));
        }
        attach(embed, payload, 'image', assetImage('banners', 'leaderboards'));
        if (i.deferred) await i.editReply(payload);
        else await i.reply(payload);
      } },
  ],
  components: [
    {
      prefix: 'top',
      canUpdatePlayer: () => false,
      async execute(ctx, i) {
        const parts = i.customId.split(':');
        const [, action, id] = parts;
        if (action === 'join' || action === 'leave') {
          if (parts.length !== 3 || !i.guildId || id !== i.guildId) { await i.deferUpdate(); return; }
          const member = { guildId: i.guildId, userId: i.user.id };
          if (action === 'join') {
            if (!ctx.db.select({ id: schema.users.discordId }).from(schema.users).where(eq(schema.users.discordId, i.user.id)).get()) {
              await i.reply({ content: 'Open /hub to start your park, then choose Join server rankings.', flags: MessageFlags.Ephemeral });
              return;
            }
            const guild = i.guild;
            const retry = { content: 'Discord could not confirm your server membership. Please try Join again.', flags: MessageFlags.Ephemeral } as const;
            if (!guild || guild.id !== member.guildId) { await i.reply(retry); return; }
            const key = and(eq(schema.leaderboardMembers.guildId, member.guildId), eq(schema.leaderboardMembers.userId, member.userId));
            // Reserve this Join before waiting on Discord. A later Leave deletes
            // the row; the completion only updates an existing reservation.
            const request = { ...member, joinRequestId: i.id };
            ctx.db.insert(schema.leaderboardMembers).values(request).onConflictDoUpdate({
              target: [schema.leaderboardMembers.guildId, schema.leaderboardMembers.userId], set: { joinRequestId: i.id },
            }).run();
            const reservation = and(key, eq(schema.leaderboardMembers.joinRequestId, i.id));
            await i.deferUpdate();
            let joinedAt: number | undefined;
            try { joinedAt = (await currentMemberJoins(guild, [member.userId])).get(member.userId); }
            catch { /* The previous enrollment stays in effect on an unavailable lookup. */ }
            if (joinedAt === undefined || !Number.isFinite(i.createdTimestamp) || joinedAt >= i.createdTimestamp) {
              ctx.db.update(schema.leaderboardMembers).set({ joinRequestId: null }).where(reservation).run();
              await i.followUp(retry);
              return;
            }
            ctx.db.update(schema.leaderboardMembers).set({ discordJoinedAt: joinedAt, joinRequestId: null }).where(reservation).run();
            const listed = ctx.db.select().from(schema.leaderboardMembers).where(key).get()?.discordJoinedAt === joinedAt;
            await i.followUp({ content: listed ? 'Your park has joined this server’s rankings.' : 'Your listing changed. Open /top to check it.',
              flags: MessageFlags.Ephemeral });
            return;
          } else {
            ctx.db.delete(schema.leaderboardMembers).where(and(
              eq(schema.leaderboardMembers.guildId, member.guildId), eq(schema.leaderboardMembers.userId, member.userId),
            )).run();
          }
          await i.reply({ content: 'You’ve left this server’s rankings. Your park can still appear on global leaderboards.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (action === 'visit') {
          await i.reply({ content: 'Open /top for current park visits.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (!ctx.config.modules.park) {
          await i.reply({ content: SHOWCASE_UNAVAILABLE, flags: MessageFlags.Ephemeral });
          return;
        }
        let targetId: string;
        if (action === 'local' && parts.length === 4 && i.guildId && id === i.guildId) {
          targetId = parts[3];
          const guild = i.guild;
          const grant = showcaseGrant(ctx, i.guildId, targetId);
          if (!grant) { await i.reply({ content: SHOWCASE_UNAVAILABLE, flags: MessageFlags.Ephemeral }); return; }
          const membership = () => ctx.db.select().from(schema.leaderboardMembers).where(and(
            eq(schema.leaderboardMembers.guildId, id), eq(schema.leaderboardMembers.userId, targetId),
          )).get();
          const unavailable = { content: 'This park is no longer listed on this server’s leaderboard.', flags: MessageFlags.Ephemeral } as const;
          const enrolledAt = membership()?.discordJoinedAt;
          if (enrolledAt == null) { await i.reply(unavailable); return; }
          await i.deferUpdate();
          const retry = { content: 'Discord could not verify this listing. Try Visit again.', flags: MessageFlags.Ephemeral } as const;
          if (!guild || guild.id !== id) { await i.followUp(retry); return; }
          const deadline = performance.now() + 10_000;
          const eligible = async () => {
            try {
              const absent = new Set<string>();
              const current = (await currentMemberJoins(guild, [targetId], deadline, absent)).get(targetId);
              if (current === undefined && !absent.has(targetId)) { await i.followUp(retry); return false; }
              if (current === enrolledAt && membership()?.discordJoinedAt === enrolledAt) return true;
            } catch {
              await i.followUp(retry);
              return false;
            }
            await i.followUp(unavailable);
            return false;
          };
          if (!await eligible()) return;
          if (!sharedSinceJoin(grant, enrolledAt)) {
            await i.followUp({ content: SHOWCASE_UNAVAILABLE, flags: MessageFlags.Ephemeral });
            return;
          }
          const map = await renderShowcaseMap(ctx, targetId, i.guildId, grant);
          const checked = await verifyVisit(ctx, guild, id, { id: targetId, grantId: grant });
          if (!checked) { await i.followUp(retry); return; }
          if (checked.joinedAt !== enrolledAt || membership()?.discordJoinedAt !== enrolledAt) {
            await i.followUp(unavailable);
            return;
          }
          const park = visitPayload(ctx, targetId, id, grant, map, checked);
          if (!park) {
            await i.followUp({ content: 'Showcase sharing changed. Open a fresh visit.', flags: MessageFlags.Ephemeral });
            return;
          }
          await i.followUp({ ...park, flags: MessageFlags.Ephemeral });
          return;
        } else if (action === 'global' && parts.length === 4 && id === i.guildId) {
          await openShowcase(ctx, i, parts[3]);
        } else if (action === 'global' || action === 'local') {
          await i.reply({ content: 'Open /top in this server for current park showcases.', flags: MessageFlags.Ephemeral });
        } else { await i.deferUpdate(); }
      },
    },
  ],
};
