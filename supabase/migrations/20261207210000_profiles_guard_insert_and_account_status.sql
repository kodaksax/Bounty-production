-- SEC-01 + SEC-02 (Admin Operations Audit, 2026-12-01).
--
-- SEC-01: a signed-in user could DELETE their own profiles row
-- (allow_profiles_delete_self) and INSERT a new one with any balance,
-- balance_frozen, Stripe Connect id, verified flag, ID status, account_status
-- or role. The protected-column guard only fired on UPDATE.
--
-- SEC-02: account_status was not a guarded column, and two permissive UPDATE
-- policies ("Users can update own profile", allow_profiles_update_self) had no
-- is_account_active() check. Permissive policies are OR'd, so
-- profiles_update_own's check never applied and a suspended or banned user
-- could set account_status = 'active' themselves.
--
-- This migration:
--   1. Makes prevent_client_writes_to_protected_profile_columns() handle INSERT.
--      On a client insert (auth.role() 'authenticated' or 'anon', the same test
--      fn_profiles_guard_is_internal uses) every server-managed column is reset
--      to its column default. The defaults are read from the catalog because
--      they differ between environments (role: 'user' NOT NULL on staging,
--      NULL on production; verified: NULL on staging, false on production).
--      The client insert/upsert that signup relies on keeps working; it just
--      cannot choose those values.
--   2. Adds account_status to the columns a client may not change on UPDATE.
--   3. Fires the guard trigger on INSERT as well as UPDATE.
--   4. Drops allow_profiles_delete_self and revokes DELETE from anon and
--      authenticated. Account deletion goes through the auth Edge Function
--      (service role -> auth.admin.deleteUser -> FK cascade).
--   5. Drops the two redundant permissive UPDATE policies so
--      profiles_update_own (auth.uid() = id AND is_account_active(auth.uid()))
--      is the only UPDATE policy.
--
-- service_role and the app.bypass_profile_guard setting still pass, exactly as
-- before. Rollback: supabase/rollbacks/{staging,production}/<this file>.down.sql

-- 1 + 2. Guard function ------------------------------------------------------

CREATE OR REPLACE FUNCTION public.prevent_client_writes_to_protected_profile_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  -- Server-managed columns. A client may not choose these on INSERT (they are
  -- reset to their defaults) or change them on UPDATE (42501).
  v_cols constant text[] := ARRAY[
    'balance', 'withdrawable_balance', 'balance_on_hold', 'balance_frozen',
    'withdrawal_count', 'last_withdrawal_at', 'cancellation_count',
    'payout_failed_at', 'payout_failure_code',
    'stripe_connect_account_id', 'stripe_customer_id', 'stripe_connect_onboarded_at',
    'stripe_connect_charges_enabled', 'stripe_connect_payouts_enabled',
    'stripe_connect_requirements', 'stripe_connect_onboarding_complete',
    'charges_enabled', 'payouts_enabled', 'details_submitted', 'disabled_reason',
    'risk_level', 'risk_score', 'account_restricted', 'restriction_reason', 'restricted_at',
    'account_status',
    'verification_status', 'kyc_verified_at', 'id_verification_status',
    'id_submitted_at', 'id_reviewed_at', 'id_reviewer_id',
    'age_verified', 'age_verified_at', 'phone_verified', 'phone_verified_at',
    'selfie_submitted_at', 'verified', 'role',
    'stripe_identity_session_id', 'stripe_identity_status',
    'id_verification_rejection_reason', 'verified_since', 'stripe_identity_last_event_at'
  ];
  v_sql      text;
  v_defaults jsonb;
BEGIN
  IF auth.role() = 'service_role'
     OR current_setting('app.bypass_profile_guard', true) = 'on'
  THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- Same caller test as fn_profiles_guard_is_internal: only PostgREST client
    -- roles are restricted. handle_new_user() (GoTrue, no JWT) and other
    -- backend inserts are untouched.
    IF COALESCE(auth.role(), '') NOT IN ('authenticated', 'anon') THEN
      RETURN NEW;
    END IF;

    SELECT 'SELECT to_jsonb(d) FROM (SELECT '
           || string_agg(
                format('%s AS %I',
                       COALESCE(pg_get_expr(ad.adbin, ad.adrelid),
                                'NULL::' || format_type(a.atttypid, a.atttypmod)),
                       a.attname),
                ', ')
           || ') d'
      INTO v_sql
      FROM pg_attribute a
      LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
     WHERE a.attrelid = 'public.profiles'::regclass
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND a.attname = ANY (v_cols);

    EXECUTE v_sql INTO v_defaults;
    NEW := jsonb_populate_record(NEW, v_defaults);
    RETURN NEW;
  END IF;

  IF NEW.balance IS DISTINCT FROM OLD.balance
     OR NEW.withdrawable_balance IS DISTINCT FROM OLD.withdrawable_balance
     OR NEW.balance_on_hold IS DISTINCT FROM OLD.balance_on_hold
     OR NEW.balance_frozen IS DISTINCT FROM OLD.balance_frozen
     OR NEW.withdrawal_count IS DISTINCT FROM OLD.withdrawal_count
     OR NEW.last_withdrawal_at IS DISTINCT FROM OLD.last_withdrawal_at
     OR NEW.cancellation_count IS DISTINCT FROM OLD.cancellation_count
     OR NEW.payout_failed_at IS DISTINCT FROM OLD.payout_failed_at
     OR NEW.payout_failure_code IS DISTINCT FROM OLD.payout_failure_code
     OR NEW.stripe_connect_account_id IS DISTINCT FROM OLD.stripe_connect_account_id
     OR NEW.stripe_customer_id IS DISTINCT FROM OLD.stripe_customer_id
     OR NEW.stripe_connect_onboarded_at IS DISTINCT FROM OLD.stripe_connect_onboarded_at
     OR NEW.stripe_connect_charges_enabled IS DISTINCT FROM OLD.stripe_connect_charges_enabled
     OR NEW.stripe_connect_payouts_enabled IS DISTINCT FROM OLD.stripe_connect_payouts_enabled
     OR NEW.stripe_connect_requirements IS DISTINCT FROM OLD.stripe_connect_requirements
     OR NEW.stripe_connect_onboarding_complete IS DISTINCT FROM OLD.stripe_connect_onboarding_complete
     OR NEW.charges_enabled IS DISTINCT FROM OLD.charges_enabled
     OR NEW.payouts_enabled IS DISTINCT FROM OLD.payouts_enabled
     OR NEW.details_submitted IS DISTINCT FROM OLD.details_submitted
     OR NEW.disabled_reason IS DISTINCT FROM OLD.disabled_reason
     OR NEW.risk_level IS DISTINCT FROM OLD.risk_level
     OR NEW.risk_score IS DISTINCT FROM OLD.risk_score
     OR NEW.account_restricted IS DISTINCT FROM OLD.account_restricted
     OR NEW.restriction_reason IS DISTINCT FROM OLD.restriction_reason
     OR NEW.restricted_at IS DISTINCT FROM OLD.restricted_at
     OR NEW.account_status IS DISTINCT FROM OLD.account_status
     OR NEW.verification_status IS DISTINCT FROM OLD.verification_status
     OR NEW.kyc_verified_at IS DISTINCT FROM OLD.kyc_verified_at
     OR NEW.id_verification_status IS DISTINCT FROM OLD.id_verification_status
     OR NEW.id_submitted_at IS DISTINCT FROM OLD.id_submitted_at
     OR NEW.id_reviewed_at IS DISTINCT FROM OLD.id_reviewed_at
     OR NEW.id_reviewer_id IS DISTINCT FROM OLD.id_reviewer_id
     OR NEW.age_verified IS DISTINCT FROM OLD.age_verified
     OR NEW.age_verified_at IS DISTINCT FROM OLD.age_verified_at
     OR NEW.phone_verified IS DISTINCT FROM OLD.phone_verified
     OR NEW.phone_verified_at IS DISTINCT FROM OLD.phone_verified_at
     OR NEW.selfie_submitted_at IS DISTINCT FROM OLD.selfie_submitted_at
     OR NEW.verified IS DISTINCT FROM OLD.verified
     OR NEW.role IS DISTINCT FROM OLD.role
     OR NEW.stripe_identity_session_id IS DISTINCT FROM OLD.stripe_identity_session_id
     OR NEW.stripe_identity_status IS DISTINCT FROM OLD.stripe_identity_status
     OR NEW.id_verification_rejection_reason IS DISTINCT FROM OLD.id_verification_rejection_reason
     OR NEW.verified_since IS DISTINCT FROM OLD.verified_since
     OR NEW.stripe_identity_last_event_at IS DISTINCT FROM OLD.stripe_identity_last_event_at
  THEN
    RAISE EXCEPTION 'Direct client writes to financial, risk, verification, account status, or Stripe Connect profile fields are not permitted. These are managed exclusively by server-side functions.'
      USING ERRCODE = '42501'; -- insufficient_privilege
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.prevent_client_writes_to_protected_profile_columns() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.prevent_client_writes_to_protected_profile_columns() FROM anon, authenticated;

-- 3. Fire on INSERT too ------------------------------------------------------

DROP TRIGGER IF EXISTS trg_prevent_client_writes_to_protected_profile_columns ON public.profiles;
CREATE TRIGGER trg_prevent_client_writes_to_protected_profile_columns
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.prevent_client_writes_to_protected_profile_columns();

-- 4. No client deletes -------------------------------------------------------

DROP POLICY IF EXISTS allow_profiles_delete_self ON public.profiles;
REVOKE DELETE ON public.profiles FROM anon, authenticated;

-- 5. One UPDATE policy, with the account-active check ------------------------

DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
DROP POLICY IF EXISTS allow_profiles_update_self ON public.profiles;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'profiles'
       AND policyname = 'profiles_update_own'
       AND with_check ILIKE '%is_account_active%'
  ) THEN
    RAISE EXCEPTION 'profiles_update_own with is_account_active() is missing; refusing to leave profiles without a guarded UPDATE policy';
  END IF;
END
$$;
