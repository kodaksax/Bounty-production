-- #1315: an admin can't resolve a dispute ("Not resolved / Unknown error").
--
-- The admin console calls supabase.rpc('fn_close_dispute_hold',
-- { p_dispute_id, p_new_status }). PostgREST picks a function by its name and
-- argument names, not by type. Staging has two with the same names:
--   fn_close_dispute_hold(integer, text)  the live one
--   fn_close_dispute_hold(uuid, text)     left from before dispute ids were numbers
-- so PostgREST can't choose and answers PGRST203 (HTTP 300) before anything
-- runs. Nothing changes: no status, no hold release, no money moved.
--
-- fn_open_dispute_hold has the same pair on staging AND production. Its RPC is
-- only used by the client's fallback for databases without
-- create_cancellation_dispute, and by services/api ("SELECT
-- fn_open_dispute_hold($1)", where Postgres can't choose either).
-- create_cancellation_dispute casts to integer, so it already reaches the right
-- one.
--
-- Checked 2026-12-23 (read-only): bounty_disputes.id is integer on both
-- projects, so the uuid versions can never find a dispute. 20261216150000 took
-- EXECUTE on them away from anon and authenticated, but PostgREST still sees
-- them when it resolves the name. No function calls them; no view or policy
-- depends on them. Dropping them leaves one candidate per name.
--
-- Rollback: supabase/rollbacks/production/20261223180000_drop_uuid_dispute_hold_overloads.down.sql
--           (staging has its own: supabase/rollbacks/staging/...)

DO $$
DECLARE
  v_id_type text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod) INTO v_id_type
    FROM pg_attribute a
   WHERE a.attrelid = 'public.bounty_disputes'::regclass
     AND a.attname = 'id'
     AND NOT a.attisdropped;
  IF v_id_type IS DISTINCT FROM 'integer' THEN
    RAISE EXCEPTION 'bounty_disputes.id is % here, not integer: the uuid dispute-hold functions may be the live ones. Nothing dropped.', v_id_type;
  END IF;
  IF to_regprocedure('public.fn_close_dispute_hold(integer,text)') IS NULL
     OR to_regprocedure('public.fn_open_dispute_hold(integer)') IS NULL THEN
    RAISE EXCEPTION 'The integer dispute-hold functions are missing here. Nothing dropped.';
  END IF;
END $$;

DROP FUNCTION IF EXISTS public.fn_close_dispute_hold(uuid, text);
DROP FUNCTION IF EXISTS public.fn_open_dispute_hold(uuid);

-- PostgREST reloads its schema cache on DDL; ask anyway so the RPC resolves
-- right away.
NOTIFY pgrst, 'reload schema';
