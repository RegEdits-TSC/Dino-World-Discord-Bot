import { MessageFlags, type ChatInputCommandInteraction, type ButtonInteraction } from 'discord.js';
import { logger } from '../../core/logger.js';

export function deliverEggReceipt(i: ButtonInteraction, eggId: number, send: () => Promise<unknown>) {
  return deliverReceipt(i, `Purchase recorded for egg #${eggId}. This confirmation can only be charged once.`, send);
}

/** The purchase has already committed when Discord receives the receipt. */
export async function deliverReceipt(i: ButtonInteraction | ChatInputCommandInteraction, content: string, send: () => Promise<unknown>) {
  try {
    await send();
  } catch {
    logger.warn('Purchase receipt delivery failed');
    const notice = { content, flags: MessageFlags.Ephemeral as const };
    try {
      if (i.replied || i.deferred) await i.followUp(notice);
      else await i.reply(notice);
    } catch {
      logger.warn('Purchase receipt fallback failed');
    }
  }
}
