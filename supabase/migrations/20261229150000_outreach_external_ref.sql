-- external_ref on the outreach tables (demand reporting, 2026-12-29).
--
-- Why: leads are logged in other tools first and copied into outreach_leads
-- and outreach_touches. With no id from the source tool, copying twice would
-- create the same lead or message twice and inflate v_outreach_funnel.
--
-- What changes: both tables get a nullable, unique external_ref holding the
-- row's id where it was first logged, for example 'attio:<entry id>' or
-- 'desk:<lead id>'; a touch adds ':first' or ':reply'. A sync can then use
-- ON CONFLICT (external_ref). Rows written by hand can leave it empty.
-- Existing rows stay as they are. Access is unchanged: service role only.
--
-- Apply order: after 20261229140000_outreach_leads.sql. No function deploy
-- depends on it. Staging first; production only on the owner's go.
-- Rollback: supabase/rollbacks/production/20261229150000_outreach_external_ref.down.sql

BEGIN;

ALTER TABLE public.outreach_leads
  ADD COLUMN IF NOT EXISTS external_ref text UNIQUE
  CHECK (external_ref IS NULL OR length(btrim(external_ref)) BETWEEN 1 AND 200);

ALTER TABLE public.outreach_touches
  ADD COLUMN IF NOT EXISTS external_ref text UNIQUE
  CHECK (external_ref IS NULL OR length(btrim(external_ref)) BETWEEN 1 AND 200);

COMMENT ON COLUMN public.outreach_leads.external_ref IS
  'Id of this lead in the tool it was logged in, so a repeated sync updates it. See 20261229150000.';
COMMENT ON COLUMN public.outreach_touches.external_ref IS
  'Id of this touch in the tool it was logged in, so a repeated sync cannot duplicate it. See 20261229150000.';

COMMIT;
