-- Keep the UTM tags of links shared from the app (#1005).
--
-- The app now tags the job and profile links it shares, and the share pages
-- (share-bounty, share-profile) store the tags with each visit. NULL means the
-- link had none: a link from before this change, or one typed by hand.
--
-- Apply before deploying those two functions, or tagged visits aren't logged
-- until it is (the pages themselves keep working).
--
-- Rollback: supabase/rollbacks/production/20261227020000_share_link_utm.down.sql

ALTER TABLE public.share_link_events
  ADD COLUMN IF NOT EXISTS utm_source text,
  ADD COLUMN IF NOT EXISTS utm_medium text,
  ADD COLUMN IF NOT EXISTS utm_campaign text;
