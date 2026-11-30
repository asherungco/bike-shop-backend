-- Add fair retry scheduling for durable Maya webhook events.
-- Existing pending events become immediately eligible and are then spread
-- across retry windows when processing fails.

ALTER TABLE public.webhook_events
  ADD COLUMN IF NOT EXISTS retry_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_retry_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS last_error text;

ALTER TABLE public.webhook_events
  ADD CONSTRAINT webhook_events_retry_count_nonnegative
  CHECK (retry_count >= 0);

CREATE INDEX IF NOT EXISTS webhook_events_maya_pending_retry_idx
  ON public.webhook_events (next_retry_at, received_at)
  WHERE provider = 'maya' AND processed_at IS NULL;
