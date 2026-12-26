-- Rollback for 20261227020000_share_link_utm.sql
-- Redeploy the previous share-bounty and share-profile first.
ALTER TABLE public.share_link_events
  DROP COLUMN IF EXISTS utm_source,
  DROP COLUMN IF EXISTS utm_medium,
  DROP COLUMN IF EXISTS utm_campaign;
