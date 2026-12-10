import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { logger } from '../../core/logger.js';

/** The purchase has already committed when Discord receives the receipt. */
export async function deliverEggReceipt(i: ButtonInteraction, eggId: number, send: () => Promise<unknown>) {
  try {
    await send();
  } catch {
    logger.warn({ eggId }, 'egg purchase receipt delivery failed');
    const notice = {
      content: `Purchase recorded for egg #${eggId}. This confirmation can only be charged once.`,
      flags: MessageFlags.Ephemeral as const,
    };
    try {
      if (i.replied || i.deferred) await i.followUp(notice);
      else await i.reply(notice);
    } catch {
      logger.warn({ eggId }, 'egg purchase receipt fallback failed');
    }
  }
}
