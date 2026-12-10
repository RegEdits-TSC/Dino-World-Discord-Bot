import { MessageFlags, type ButtonInteraction, type InteractionUpdateOptions } from 'discord.js';
import { logger } from '../../core/logger.js';

/** The purchase has already committed when Discord receives the receipt. */
export async function updateEggReceipt(i: ButtonInteraction, eggId: number, payload: InteractionUpdateOptions) {
  try {
    await i.update(payload);
  } catch {
    logger.warn({ eggId }, 'egg purchase receipt update failed');
    const notice = {
      content: `Purchase recorded for egg #${eggId}. The purchase is complete.`,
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
