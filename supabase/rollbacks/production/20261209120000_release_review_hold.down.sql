-- Rollback for 20261209120000_release_review_hold.sql.
-- First redeploy the previous wallet, bounty-payments and webhooks functions:
-- the new ones refuse releases when these functions are missing.
-- The tables are kept (review and Radar history are evidence); only the
-- behaviour is removed. The widened admin_action_log constraint is left as is,
-- because rows may already use the new values.
BEGIN;
DROP TRIGGER IF EXISTS trg_wallet_tx_guard_held_settlement ON public.wallet_transactions;
DROP TRIGGER IF EXISTS trg_wallet_tx_alert_large_release ON public.wallet_transactions;
DROP TRIGGER IF EXISTS trg_bounty_payments_complete_reviewed ON public.bounty_payments;
DROP TRIGGER IF EXISTS trg_bounty_v3_funding_complete_reviewed ON public.bounty_v3_funding;
DROP FUNCTION IF EXISTS public.fn_guard_held_settlement();
DROP FUNCTION IF EXISTS public.fn_alert_large_wallet_release();
DROP FUNCTION IF EXISTS public.fn_complete_reviewed_bounty_on_settlement();
DROP FUNCTION IF EXISTS public.fn_evaluate_release_hold(uuid, uuid, uuid, numeric, timestamptz, text);
DROP FUNCTION IF EXISTS public.fn_approve_release_review(uuid, uuid, uuid, text[]);
DROP FUNCTION IF EXISTS public.fn_finish_reviewed_release(uuid);
DROP FUNCTION IF EXISTS public.admin_reject_release_review(uuid, text);
DROP FUNCTION IF EXISTS public.admin_release_reviews();
DROP FUNCTION IF EXISTS public.fn_raise_release_alert(uuid, numeric, boolean, jsonb);
DROP FUNCTION IF EXISTS public.fn_close_release_hold_alert(uuid, uuid, text);
NOTIFY pgrst, 'reload schema';
COMMIT;
