import { MessageFlags, type ChatInputCommandInteraction, type ButtonInteraction, type ActionRowBuilder, type ButtonBuilder } from 'discord.js';
import { logger } from '../../core/logger.js';

export function deliverEggReceipt(i: ButtonInteraction, eggId: number, send: () => Promise<unknown>) {
  return deliverReceipt(i, `Purchase recorded for egg #${eggId}. This confirmation can only be charged once.`, send);
}

/** The action has already committed when Discord receives the receipt. */
export async function deliverReceipt(i: ButtonInteraction | ChatInputCommandInteraction, content: string, send: () => Promise<unknown>,
  controls?: ActionRowBuilder<ButtonBuilder>[] | (() => ActionRowBuilder<ButtonBuilder>[] | undefined)) {
  try {
    await send();
  } catch {
    logger.warn('Action receipt delivery failed');
    // A failed edit may have yielded to a reset. Optional controls must
    // never prevent delivery of the committed receipt.
    const notice = () => {
      let components;
      try { components = typeof controls === 'function' ? controls() : controls; }
      catch { logger.warn('Receipt controls unavailable'); }
      return { content, flags: MessageFlags.Ephemeral as const, ...(components && { components }) };
    };
    try {
      if (i.replied || i.deferred) await i.followUp(notice());
      else {
        try { await i.reply(notice()); }
        catch (error) {
          // Discord can acknowledge the original response before the local flags update.
          if (typeof error !== 'object' || !error || !('code' in error) || error.code !== 40060) throw error;
          await i.webhook.send(notice());
        }
      }
    } catch {
      logger.warn('Action receipt fallback failed');
    }
  }
}
