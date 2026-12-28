import { ComponentType, MessageFlags, type ButtonInteraction, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import type { AttachmentBuilder } from 'discord.js';
import { rankSignals } from './rank.js';
import type { HubSignal, HubSection } from './types.js';

export interface Payload {
  embeds: EmbedBuilder[];
  components?: ActionRowBuilder<ButtonBuilder>[];
  files?: AttachmentBuilder[];
}

// Display order, and the order fields are added in. Not the ranking — rankSignals owns that
// and reads lossAtMs, never this array.
const SECTIONS: Array<{ key: HubSection; title: string }> = [
  { key: 'ready', title: 'Ready now' },
  { key: 'attention', title: 'Needs you' },
  { key: 'claim', title: 'Ready to claim' },
  { key: 'waiting', title: 'Waiting on' },
  { key: 'goals', title: 'Working toward' },
];

export function hubRefreshId(owner: string, park: string): string {
  return `hub:refresh:${owner}:${park}`;
}

// Discovery receipts keep the exact original button ID. Looking up a new key
// here could turn a delayed receipt into access to a replacement park.
export function hubReceiptNavigation(i: ButtonInteraction, enabled: boolean) {
  // Old Hub meal text still needs clearing when there is no safe return button.
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  if (!i.message?.flags?.has(MessageFlags.Ephemeral)) return { fromHub: false, rows };
  for (const row of i.message.components) {
    if (row.type !== ComponentType.ActionRow) continue;
    for (const button of row.components) {
      if (button.type !== ComponentType.Button || !button.customId) continue;
      const [prefix, action, owner, park, ...extra] = button.customId.split(':');
      if (prefix !== 'hub' || action !== 'refresh' || owner !== i.user.id) continue;
      if (enabled && !button.disabled && park && !extra.length) {
        rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(button.customId).setLabel('Back to Hub').setStyle(ButtonStyle.Secondary),
        ));
      }
      return { fromHub: true, rows };
    }
  }
  return { fromHub: false, rows };
}

export function hubCardPayload(signals: HubSignal[], userId: string, park: string): Payload {
  const embed = new EmbedBuilder()
    .setTitle('🧭 What now?')
    .setColor(0x3ba55c);

  for (const section of SECTIONS) {
    const lines = signals.filter((s) => s.section === section.key).map((s) => s.text);
    // An empty field VALUE throws in tests/lib/discord-limits.ts, which every fake send runs.
    // Omitting the field is the house answer for a section with nothing in it; the goals
    // section is never empty by construction, so the card can never be fieldless.
    if (lines.length > 0) embed.addFields({ name: section.title, value: lines.join('\n') });
  }

  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  const pinned = signals.filter(s => s.id === 'trades-paused' || s.control?.customId.startsWith('hubseason:') || s.control?.customId.startsWith('hubdaily:'));
  const ranked = rankSignals(signals.filter(s => !pinned.includes(s)));
  if (ranked.length > 0) {
    components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...ranked.map((s) => new ButtonBuilder()
        .setCustomId(s.control!.customId)
        .setLabel(s.control!.label)
        .setStyle(s.control!.style)),
    ));
  }

  // Navigation stays accessible even when all five ranked action seats are taken.
  // It exists because most reused controls reply ephemerally and leave THIS card's labels
  // stale; one Refresh retires that whole class instead of a proxy handler per subsystem.
  const navigation = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(hubRefreshId(userId, park))
      .setLabel('🔄 Refresh').setStyle(ButtonStyle.Secondary),
  );
  for (const { control } of pinned) {
    if (control) navigation.addComponents(new ButtonBuilder().setCustomId(control.customId).setLabel(control.label).setStyle(control.style));
  }
  components.push(navigation);

  // No `files` key: this payload ships no art, and an empty array would read as "replace the
  // attachment set" at a send site that means "there are none".
  return { embeds: [embed], components };
}
