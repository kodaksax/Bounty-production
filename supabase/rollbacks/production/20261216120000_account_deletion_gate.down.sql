-- Rollback for 20261216120000_account_deletion_gate.sql (production).
--
-- Accounts can be deleted again with nothing checked in the database.
-- Redeploy the previous auth function first: the current one refuses to
-- delete when it cannot call fn_account_deletion_blockers.

BEGIN;

CREATE OR REPLACE FUNCTION public.handle_user_deletion_cleanup()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_user_id uuid;
BEGIN
  v_user_id := OLD.id;

  -- Snapshot ownership before either FK's ON DELETE SET NULL cascades.
  -- Matches poster_id OR user_id -- the archival UPDATE just below only ever
  -- checked user_id, which happens to be harmless today only because the two
  -- columns are always dual-written identically; this snapshot doesn't rely
  -- on that staying true.
  UPDATE bounties
  SET former_poster_id = v_user_id
  WHERE (poster_id = v_user_id OR user_id = v_user_id)
    AND former_poster_id IS NULL;

  UPDATE bounties
  SET
    status = 'archived',
    updated_at = NOW()
  WHERE user_id = v_user_id
    AND status IN ('open', 'in_progress');

  INSERT INTO wallet_transactions (
    user_id,
    type,
    amount,
    bounty_id,
    description,
    status,
    created_at
  )
  SELECT
    NULL,
    'refund'::wallet_tx_type_enum,
    wt.amount,
    wt.bounty_id,
    'Auto-refund due to user account deletion',
    'completed'::wallet_tx_status_enum,
    NOW()
  FROM wallet_transactions wt
  WHERE wt.user_id = v_user_id
    AND wt.type = 'escrow'
    AND wt.status = 'pending';

  UPDATE wallet_transactions
  SET
    status = 'completed',
    updated_at = NOW()
  WHERE user_id = v_user_id
    AND type = 'escrow'
    AND status = 'pending';

  -- Ownerless legacy bounties are archived rather than reopened: nobody
  -- could manage them on the board.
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

  BEGIN
    DELETE FROM notifications WHERE user_id = v_user_id;
  EXCEPTION
    WHEN undefined_table THEN
      NULL;
  END;

  BEGIN
    DELETE FROM push_tokens WHERE user_id = v_user_id;
  EXCEPTION
    WHEN undefined_table THEN
      NULL;
  END;

  BEGIN
    DELETE FROM notification_preferences WHERE user_id = v_user_id;
  EXCEPTION
    WHEN undefined_table THEN
      NULL;
  END;

  RETURN OLD;
EXCEPTION
  WHEN OTHERS THEN
    RAISE WARNING 'Error in handle_user_deletion_cleanup for user %: %', v_user_id, SQLERRM;
    RETURN OLD;
END;
$function$;

REVOKE ALL ON FUNCTION public.handle_user_deletion_cleanup() FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.fn_account_deletion_blockers(uuid);

COMMIT;
