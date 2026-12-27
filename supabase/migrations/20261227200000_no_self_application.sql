-- Nobody can apply to their own bounty.
--
-- The app never offers it; this makes the database say so too. No such row has
-- ever existed in production (checked 2026-12-27).
--
-- The insert policy already forces poster_id to be the bounty's owner, so this
-- row alone is enough to judge. NOT VALID: new and changed rows are checked,
-- and a test row on staging doesn't block the migration.

BEGIN;

ALTER TABLE public.bounty_requests
  DROP CONSTRAINT IF EXISTS bounty_requests_not_own_bounty;
ALTER TABLE public.bounty_requests
  ADD CONSTRAINT bounty_requests_not_own_bounty
  CHECK (hunter_id IS DISTINCT FROM poster_id OR hunter_id IS NULL) NOT VALID;

COMMIT;
