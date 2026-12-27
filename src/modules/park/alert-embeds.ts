import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { assetImage, attach } from '../../core/images.js';
import type { NotifyPayload } from '../../core/notify.js';
import type { EscapeAlert, IncomeCapAlert, SeasonEndAlert } from './alert-detect.js';

const MAX_LISTED = 5;

function fmtRemaining(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins < 60) return `~${mins}m`;
  return `~${Math.round(mins / 60)}h`;
}

/**
 * One combined alert for one player.
 *
 * MUST be built fresh per user inside the sweep's fan-out, never once outside it: the
 * DM belongs to one player's current conditions. It carries no `attachments` key — MessagePayload
 * pushes into an explicit array in place and only shallow-copies it.
 */
export function alertPayload(
  userId: string, escapes: EscapeAlert[], income: IncomeCapAlert | null,
  season: (SeasonEndAlert & { claimCommand?: '/season' | '/hub' }) | null, now: number, hub: boolean, park: string, account: string,
): (Exclude<NotifyPayload, string> & { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[] }) | null {
  // An alert with no conditions is not an empty alert, it is no alert. Returning null here
  // means no caller can coerce this function into building `setDescription('')`, which
  // @discordjs/builders' embed validator rejects outright — the crash is removed by
  // construction rather than defended against at every call site.
  if (escapes.length === 0 && !income && !season) return null;

  const lines: string[] = [];

  if (escapes.length > 0) {
    const shown = escapes.slice(0, MAX_LISTED)
      .map((e) => `**${e.name}** escapes in ${fmtRemaining(e.escapeAt - now)}`)
      .join(' · ');
    const hidden = escapes.length - MAX_LISTED;
    lines.push(`**🦖 Unsettled dinos** — ${shown}${hidden > 0 ? ` · **+${hidden} more**` : ''}`);
  }
  if (income) {
    // Never quote a precise "stopped earning at" instant: capAt is an upper bound, and a
    // starving park stops earlier (accruedIncome clamps per dino at escapeAt/hungerZero).
    lines.push(`**💰 Income capped** — **${income.pending.toLocaleString('en-US')}** cash pending at your ${income.capHours}-hour cap, no longer growing`);
  }
  if (season) {
    const days = Math.max(1, Math.ceil((season.endsAt - now) / 86_400_000));
    lines.push(`**🎖️ Season ends in ${days}d** — ${season.unclaimed} reward(s) unclaimed. **${season.claimCommand ?? '/season'}** to claim.`);
  }

  // A season-only DM has no dino or income to attend to — title it for what it actually
  // is (a rewards deadline) rather than the escape/income-cap framing that fits the other
  // two conditions.
  const title = escapes.length === 0 && !income && season
    ? '🎖️ Season ending soon'
    : '🚨 Your park needs you';
  const embed = new EmbedBuilder().setColor(0xe67e22)
    .setTitle(title)
    .setDescription(lines.join('\n'))
    .setFooter({ text: 'Turn these off any time with /park alerts state:off' });

  const payload: Exclude<NotifyPayload, string> & {
    embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[];
  } = { embeds: [embed], components: [] };

  // Domain-data ternary, deliberately OUTSIDE attach(): a park with no escapes is not a
  // missing asset, it is a different banner. The three arms track the title chosen above —
  // escapes lead, then income, and a season-ONLY alert gets the season banner so the
  // picture agrees with the '🎖️ Season ending soon' framing. Reachability: the null guard
  // at the top of this function means escapes.length === 0 && !income implies season !== null.
  //
  // Every name stays a literal ON THIS LINE. tests/images.test.ts scrapes banner names one
  // source line at a time, taking every quoted string after `assetImage('banners'` — hoisting
  // the choice into a `const banner` would silently drop all three names from that coverage.
  // The SEED rides the whole ternary for a different reason — not the scrape, which would
  // survive one call per arm just fine, since each arm's literal would sit on a line
  // carrying its own `assetImage('banners'`. userId picks which face of the banner this
  // player sees (an alert has no object to key on, so the face keys on the player it is
  // addressed to and stays stable across every alert they get), and only `collect` ships
  // -vN siblings today. For care_neglect and season assetImage returns the base file
  // unchanged — pickVariant's `count === 0` early return in src/core/images.ts makes that
  // a contract, not a coincidence — so seeding all three arms costs nothing, keeps the
  // call in one readable piece, and self-activates if either base ever gains faces.
  attach(embed, payload, 'image',
    assetImage('banners', escapes.length > 0 ? 'care_neglect' : income ? 'collect' : 'season', userId));

  const row = new ActionRowBuilder<ButtonBuilder>();
  if (escapes.length > 0) {
    row.addComponents(new ButtonBuilder().setCustomId(`alert:feedall:${userId}:${park}`)
      .setLabel('🍖 Feed all').setStyle(ButtonStyle.Primary));
  }
  if (income) {
    row.addComponents(new ButtonBuilder().setCustomId(`alert:bank:${userId}:${park}`)
      .setLabel('💰 Collect').setStyle(ButtonStyle.Success));
  }
  if (hub) {
    // Raw string: the park module must not import the hub, for the reason recorded on the
    // park-card mint (src/modules/park/embeds.ts). Gated on the module flag by the caller,
    // since ModuleRegistry filters to enabled modules — an ungated mint is a button that
    // silently does nothing. Before Mute so Mute stays the row's last button.
    row.addComponents(new ButtonBuilder().setCustomId(`hub:open:${userId}:${park}`)
      .setLabel('🧭 What now?').setStyle(ButtonStyle.Secondary));
  }
  row.addComponents(new ButtonBuilder().setCustomId(`alert:silence:${userId}:${park}:${account}`)
    .setLabel('🔕 Mute alerts').setStyle(ButtonStyle.Secondary));
  payload.components.push(row);

  return payload;
}
