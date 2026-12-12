ALTER TABLE `tx_log` ADD `feed_batch` text;
--> statement-breakpoint
-- Older builds would insert a zero-value reversal and permanently consume the refund.
CREATE TRIGGER guard_feed_batch_refund BEFORE INSERT ON tx_log
WHEN NEW.reverses_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM tx_log AS charge WHERE charge.id = NEW.reverses_id
    AND charge.reason = 'feed:batch:v1'
    AND (NEW.reason <> 'reverse:feed:batch:v1' OR NEW.user_id <> charge.user_id
         OR NEW.feed_batch IS NULL OR NEW.feed_batch IS NOT charge.feed_batch)
)
BEGIN
  SELECT RAISE(ABORT, 'Feed All requires a whole-batch refund');
END;