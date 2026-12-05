-- Rollback for 20261201120000_poster_hunter_calls.sql
--
-- Removes calling entirely: the sweep cron, the functions, the three tables
-- (call history and every verified calling number are DELETED), and the two
-- call notification types. call_missed rows in public.notifications are
-- deleted first, because the restored type list does not allow them.
--
-- Turn calling off first (CALLS_ENABLED unset on the calls function and the
-- PostHog flag poster-hunter-calls off), so no call starts mid-rollback.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'call-sessions-sweep';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_publication_tables
             WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'call_sessions') THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.call_sessions;
  END IF;
END $$;

DROP FUNCTION IF EXISTS public.fn_call_sweep();
DROP FUNCTION IF EXISTS public.fn_call_apply_event(uuid, text, text, text, integer, text);
DROP FUNCTION IF EXISTS public.fn_call_claim_inbound(text, text);
DROP FUNCTION IF EXISTS public.fn_call_notify_incoming(uuid);
DROP FUNCTION IF EXISTS public.fn_call_notify_missed(uuid);
DROP FUNCTION IF EXISTS public.fn_call_cancel(uuid, uuid);
DROP FUNCTION IF EXISTS public.fn_call_start(uuid, uuid, uuid, text);
DROP FUNCTION IF EXISTS public.fn_call_lock_people(uuid, uuid);
DROP FUNCTION IF EXISTS public.fn_call_number_upsert(uuid, text);
DROP FUNCTION IF EXISTS public.rpc_remove_call_number();
DROP FUNCTION IF EXISTS public.rpc_set_calls_enabled(boolean);
DROP FUNCTION IF EXISTS public.rpc_my_call_number();
DROP FUNCTION IF EXISTS public.rpc_call_availability(uuid, uuid);
DROP FUNCTION IF EXISTS public.fn_call_eligibility(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public.fn_call_user_has_callable_job(uuid);
DROP FUNCTION IF EXISTS public.fn_call_in_quiet_hours(uuid);
DROP FUNCTION IF EXISTS public.fn_call_after_completion_window();

DROP TABLE IF EXISTS public.call_provider_events;
DROP TABLE IF EXISTS public.call_sessions;
DROP TABLE IF EXISTS public.user_call_numbers;

DELETE FROM public.notifications WHERE type IN ('call_missed', 'call_incoming');

-- Removes only the two call types. 'support_reply' (#1062) stays allowed:
-- rolling calls back must not take another feature's notifications with it.
-- If #1062 is not applied, allowing it is harmless.
ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY[
  'application', 'acceptance', 'completion', 'payment', 'message', 'follow',
  'cancellation_request', 'cancellation_accepted', 'cancellation_rejected',
  'dispute_created', 'dispute_resolved', 'workflow_dispute_created',
  'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed',
  'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated',
  'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled',
  'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed',
  'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled',
  'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge',
  'application_pending_reminder', 'application_expired', 'rating_reminder',
  'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter',
  'bounty_location_nudge', 'application_closure_digest',
  'proof_consent_request',
  'moderation_alert',
  'offer_not_chosen',
  'support_reply'
]::text[]));

COMMIT;
