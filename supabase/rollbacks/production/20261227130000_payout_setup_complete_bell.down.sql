-- Rollback for supabase/migrations/20261227130000_payout_setup_complete_bell.sql (#1238).
-- Nothing to undo in the database: 'payout_setup_complete' stays in
-- notifications_type_check. Removing it would fail once a bell row of that type
-- exists, and an unused allowed value is harmless (the same choice earlier type
-- migrations made). To stop the bell entries, put skipInApp back on the notice
-- in supabase/functions/webhooks/index.ts.

SELECT 1;
