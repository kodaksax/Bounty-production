-- Rollback for 20270101120000_admin_wallet_card_refund.sql
-- The admin "Return to card" route answers "unavailable" and moves nothing.
-- 'wallet_card_refund' stays in the audit log's allowed types: the log is
-- append-only and may hold such rows.

BEGIN;

DROP FUNCTION IF EXISTS public.admin_begin_wallet_card_refund(uuid, uuid, numeric, text, integer);

COMMIT;
