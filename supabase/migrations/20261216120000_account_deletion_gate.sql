-- An account can't be deleted while money or another person depends on it
-- (#1163).
--
-- BEFORE
--   Nothing checked. Deleting an account
--     * archived the poster's jobs, including ones a helper was working on,
--       and left any escrow held on them with no owner and no way to settle;
--     * dropped whatever was left in the wallet (wallet_transactions.user_id
--       is ON DELETE SET NULL);
--     * deleted the disputes the person had opened (initiator_id CASCADEs).
--   The cleanup's "refund" step looked for escrow with status 'pending'. There
--   has never been one: escrow is written as 'completed'. And the whole
--   cleanup ran under WHEN OTHERS -> RAISE WARNING, so when any step failed
--   every step was undone and the account was deleted anyway.
--
-- NOW
--   fn_account_deletion_blockers(user) lists what has to be settled first. The
--   app asks before it offers to delete, the auth function asks again and
--   answers 409 with the list, and the delete trigger asks a third time inside
--   the transaction, so a job accepted in between, or a delete from the
--   dashboard, is covered too.
--
--   The refund step is gone: with the check in front there is never escrow to
--   settle here, and this is not the place to move money. Errors are no longer
--   swallowed: the delete fails as a whole and the account is still there.
--
-- What blocks a deletion
--   job_as_poster, job_as_helper   a job in progress or with a cancellation
--                                  waiting for an answer
--   open_dispute                   as either side
--   money_held                     on a job they posted, by the same rule that
--                                  refuses to delete a job
--                                  (fn_bounty_unsettled_escrow_reason). A
--                                  refund Stripe already accepted does not count
--   withdrawal_pending             money on its way to their bank
--   balance                        $1 or more in the wallet. Less than that
--                                  can't be paid out; the app says the amount
--                                  is given up before it asks for confirmation
--   balance_owed                   a wallet below zero
--
-- Open jobs with no one hired don't block: they are taken down and the people
-- who offered are told, as when a poster takes a job down.
--
-- Support can still remove an account that can't be settled, from a direct
-- database session, after recording why:
--   BEGIN; SET LOCAL app.account_deletion_override = 'on'; DELETE ...; COMMIT;
-- Clients can't set it: PostgREST exposes no way to, and they hold no DELETE
-- on profiles.
--
-- Rollback: supabase/rollbacks/{production,staging}/20261216120000_account_deletion_gate.down.sql

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_account_deletion_blockers(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH mine AS (
    SELECT b.id,
           COALESCE(NULLIF(btrim(b.title), ''), 'Untitled job') AS title,
           b.amount,
           b.status::text AS status,
           b.created_at,
           (p_user_id IN (b.poster_id, b.user_id)) IS TRUE AS posted,
           (b.accepted_by = p_user_id) IS TRUE AS hired
      FROM public.bounties b
     WHERE p_user_id IN (b.poster_id, b.user_id, b.accepted_by)
  ),
  active AS (
    SELECT * FROM mine WHERE status IN ('in_progress', 'cancellation_requested')
  ),
  -- Only jobs not already named above, so one job is never two reasons.
  held AS (
    SELECT m.*
      FROM mine m
     WHERE m.posted
       AND m.id NOT IN (SELECT id FROM active)
       AND (
         COALESCE(public.fn_bounty_unsettled_escrow_reason(m.id), 'stripe_payment_refund_pending') <> 'stripe_payment_refund_pending'
         -- No code path writes a pending escrow. If one ever does, it is money.
         OR EXISTS (SELECT 1 FROM public.wallet_transactions w
                     WHERE w.bounty_id = m.id AND w.type::text = 'escrow' AND w.status::text = 'pending')
       )
  ),
  disputed AS (
    SELECT DISTINCT ON (b.id) b.id, COALESCE(NULLIF(btrim(b.title), ''), 'Untitled job') AS title, b.created_at
      FROM public.bounty_disputes d
      JOIN public.bounties b ON b.id = d.bounty_id
     WHERE d.status IN ('open', 'under_review', 'stripe_dispute')
       AND p_user_id IN (d.initiator_id, d.respondent_id, b.poster_id, b.user_id, b.accepted_by)
  ),
  wallet AS (
    SELECT COALESCE(p.balance, 0)::numeric(12, 2) AS balance,
           COALESCE(p.withdrawable_balance, 0)::numeric(12, 2) AS withdrawable
      FROM public.profiles p
     WHERE p.id = p_user_id
  ),
  payouts AS (
    SELECT count(*)::int AS n, COALESCE(sum(abs(w.amount)), 0)::numeric(12, 2) AS amount
      FROM public.wallet_transactions w
     WHERE w.user_id = p_user_id AND w.type::text = 'withdrawal' AND w.status::text = 'pending'
  ),
  reasons AS (
    SELECT 1 AS rank, jsonb_build_object('code', 'job_as_poster', 'count', count(*),
             'titles', to_jsonb((array_agg(title ORDER BY created_at DESC))[1:3])) AS reason
      FROM active WHERE posted HAVING count(*) > 0
    UNION ALL
    SELECT 2, jsonb_build_object('code', 'job_as_helper', 'count', count(*),
             'titles', to_jsonb((array_agg(title ORDER BY created_at DESC))[1:3]))
      FROM active WHERE hired AND NOT posted HAVING count(*) > 0
    UNION ALL
    SELECT 3, jsonb_build_object('code', 'open_dispute', 'count', count(*),
             'titles', to_jsonb((array_agg(title ORDER BY created_at DESC))[1:3]))
      FROM disputed HAVING count(*) > 0
    UNION ALL
    SELECT 4, jsonb_build_object('code', 'money_held', 'count', count(*), 'amount', sum(amount),
             'titles', to_jsonb((array_agg(title ORDER BY created_at DESC))[1:3]))
      FROM held HAVING count(*) > 0
    UNION ALL
    SELECT 5, jsonb_build_object('code', 'withdrawal_pending', 'count', n, 'amount', amount)
      FROM payouts WHERE n > 0
    UNION ALL
    SELECT 6, jsonb_build_object('code', 'balance', 'amount', balance, 'withdrawable', withdrawable)
      FROM wallet WHERE balance >= 1
    UNION ALL
    SELECT 7, jsonb_build_object('code', 'balance_owed', 'amount', abs(balance))
      FROM wallet WHERE balance < 0
  )
  SELECT jsonb_build_object(
    'reasons', COALESCE((SELECT jsonb_agg(reason ORDER BY rank) FROM reasons), '[]'::jsonb),
    -- What deleting will do, for the confirmation.
    'open_jobs', (SELECT count(*) FROM mine WHERE posted AND status = 'open'),
    'pending_offers', (SELECT count(*) FROM public.bounty_requests r WHERE r.hunter_id = p_user_id AND r.status::text = 'pending'),
    'given_up', COALESCE((SELECT balance FROM wallet WHERE balance > 0 AND balance < 1), 0)
  );
$$;

COMMENT ON FUNCTION public.fn_account_deletion_blockers(uuid) IS
  'What must be settled before this account can be deleted ({reasons: [...]}, empty when nothing), plus what deleting will close. Used by DELETE /auth/delete-account and the delete trigger.';

REVOKE ALL ON FUNCTION public.fn_account_deletion_blockers(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_account_deletion_blockers(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.handle_user_deletion_cleanup()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_user_id uuid := OLD.id;
  v_reasons jsonb;
BEGIN
  IF COALESCE(current_setting('app.account_deletion_override', true), '') <> 'on' THEN
    v_reasons := public.fn_account_deletion_blockers(v_user_id) -> 'reasons';
    IF jsonb_array_length(v_reasons) > 0 THEN
      RAISE EXCEPTION 'account_deletion_blocked: %',
        (SELECT string_agg(r ->> 'code', ', ') FROM jsonb_array_elements(v_reasons) r)
        USING ERRCODE = '55000',
              HINT = 'Settle these first. See fn_account_deletion_blockers().';
    END IF;
  END IF;

  -- Snapshot ownership before either FK's ON DELETE SET NULL cascades.
  -- Matches poster_id OR user_id: the two are always written together, and
  -- this does not rely on it.
  UPDATE bounties
  SET former_poster_id = v_user_id
  WHERE (poster_id = v_user_id OR user_id = v_user_id)
    AND former_poster_id IS NULL;

  -- Take open jobs down. The close trigger tells everyone who offered.
  UPDATE bounties
  SET
    status = 'archived',
    updated_at = NOW()
  WHERE (poster_id = v_user_id OR user_id = v_user_id)
    AND status IN ('open', 'in_progress');

  -- Jobs they worked on. One in progress only gets here through the override.
  -- Ownerless legacy jobs are archived rather than reopened: nobody could
  -- manage them on the board.
  UPDATE bounties
  SET
    accepted_by = NULL,
    status = CASE
      WHEN status = 'in_progress'
        AND (poster_id IS NOT NULL OR user_id IS NOT NULL) THEN 'open'
      WHEN status = 'in_progress' THEN 'archived'
      ELSE status
    END,
    updated_at = NOW()
  WHERE accepted_by = v_user_id;

  UPDATE bounty_requests
  SET
    status = 'rejected',
    updated_at = NOW()
  WHERE hunter_id = v_user_id
    AND status = 'pending';

  -- The rest of the person's own rows go with the profile (ON DELETE CASCADE).
  -- These three are still removed by hand: not every environment has had the
  -- foreign keys for them.
  BEGIN
    DELETE FROM notifications WHERE user_id = v_user_id;
  EXCEPTION WHEN undefined_table THEN NULL;
  END;
  BEGIN
    DELETE FROM push_tokens WHERE user_id = v_user_id;
  EXCEPTION WHEN undefined_table THEN NULL;
  END;
  BEGIN
    DELETE FROM notification_preferences WHERE user_id = v_user_id;
  EXCEPTION WHEN undefined_table THEN NULL;
  END;

  RETURN OLD;
END;
$function$;

REVOKE ALL ON FUNCTION public.handle_user_deletion_cleanup() FROM PUBLIC, anon, authenticated;

COMMIT;
