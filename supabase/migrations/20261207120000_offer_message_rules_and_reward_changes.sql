-- Migration: offer-message rules and safe reward changes (GitHub #1078)
-- Date: 2026-12-07
-- Rollback: supabase/rollbacks/production/20261207120000_offer_message_rules_and_reward_changes.down.sql
--
-- 1. The message a hunter sends with an offer (bounty_requests.message)
--    - may be up to 1,000 characters (it had no server limit at all; one
--      client screen capped it at 300, the other had no cap), and
--    - may not contain a phone number, an email address or a website link.
--    Enforced here, so every way of applying (both app screens, the
--    services/api POST, any direct PostgREST insert) gets the same rule.
--    fn_application_contact_info_kinds mirrors findContactInfo in
--    lib/utils/application-message-rules.ts; both are tested against
--    __tests__/fixtures/application-contact-cases.json
--    (scripts/verify-application-rules-pglite.mjs). Existing rows are not
--    re-checked: the trigger runs on INSERT and on a changed message only.
--
-- 2. The reward (bounties.amount / is_for_honor) can change only while that
--    is safe for money already promised:
--      - the job is open and nobody has been hired;
--      - no money has been taken for it yet (no wallet escrow row, no
--        bounty_payments row, no v3 funding row). Jobs funded at post would
--        otherwise have an escrow for a different amount than the reward;
--      - it never goes DOWN while someone has a pending offer on it (they
--        offered for the higher amount).
--    Raising before hire needs no money now: on at_accept jobs (every job
--    posted since 2026-09) the poster pays the reward when they choose
--    someone, and fn_accept_bounty_request reads the amount at that moment.
--    The guard is a trigger, so the edit form, the Fastify PATCH route
--    (service role) and direct PostgREST updates all get it. A maintenance
--    script can SET LOCAL bounty.allow_reward_change = 'on'.
--
--    rpc_bounty_reward_status / rpc_set_bounty_reward back the poster's
--    "Change reward" control: owner only, minimum from posting_policy_config,
--    $10,000 maximum (the composer's MAX_ESCROW_CENTS), whole cents, and a
--    stale-screen check (p_expected_amount).
--
-- Existing objects changed: bounty_requests gets a CHECK and a trigger;
-- bounties gets a trigger; fn_bounties_enforce_funding_before_work loses its
-- offer freeze (now in the reward guard), nothing else.

BEGIN;

-- ── 1. Offer messages ────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.fn_application_contact_info_kinds(p_text text)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- Keep in step with lib/utils/application-message-rules.ts.
  c_strong    constant text := 'com|net|org|io|ly|gg|xyz|biz';
  c_word      constant text := 'co|app|me|info|us|tv|link|site|online|shop|store|dev|edu|gov|page|website|blog|tech';
  c_short     constant text := 'goo\.gl|is\.gd|v\.gd|linktr\.ee|t\.me|wa\.me';
  c_providers constant text := 'gmail|yahoo|hotmail|outlook|icloud|aol|protonmail|proton';
  c_words     constant text[] := ARRAY['zero','one','two','three','four','five','six','seven','eight','nine'];
  v_cased  text;
  v_lower  text;
  v_nolink text;
  v_kinds  text[] := ARRAY[]::text[];
  v_run    text;
  v_groups text[];
  v_digits text;
  v_shape  text;
  v_phone  boolean := false;
  i        int;
BEGIN
  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RETURN v_kinds;
  END IF;

  -- Normalize (case kept; see the WORD TLD check below).
  v_cased := normalize(p_text, NFKC);
  v_cased := regexp_replace(v_cased, '[​-‍⁠﻿]', '', 'g');
  FOR i IN 1..10 LOOP
    v_cased := regexp_replace(v_cased, '\y' || c_words[i] || '\y', (i - 1)::text, 'gi');
  END LOOP;
  v_cased := regexp_replace(v_cased, '\s*[[({<]\s*(?:at|@)\s*[])}>]\s*', '@', 'gi');
  v_cased := regexp_replace(v_cased, '\s*[[({<]\s*(?:dot|\.)\s*[])}>]\s*', '.', 'gi');
  v_cased := regexp_replace(v_cased, '\s+dot\s+', '.', 'gi');
  v_cased := regexp_replace(v_cased, '\s+at\s+(?=(?:' || c_providers || ')\.)', '@', 'gi');
  v_cased := regexp_replace(v_cased, '\s+\.\s*(?=(?:com|net|org)\y)', '.', 'gi');
  v_cased := regexp_replace(v_cased, '([a-z0-9._%+-])\s*@\s*([a-z0-9])', '\1@\2', 'gi');
  v_lower := lower(v_cased);

  -- Phone: runs of digits with at most 3 separators between digits.
  FOR v_run IN
    SELECT m[1] FROM regexp_matches(v_lower, '(\+?[0-9](?:[ \t().-]{0,3}[0-9])*)', 'g') AS m
  LOOP
    v_groups := array_remove(regexp_split_to_array(v_run, '[^0-9]+'), '');
    v_digits := array_to_string(v_groups, '');
    IF left(v_run, 1) = '+' AND length(v_digits) BETWEEN 8 AND 15 THEN
      v_phone := true;
      EXIT;
    END IF;
    IF length(v_digits) = 10 OR (length(v_digits) = 11 AND left(v_digits, 1) = '1') THEN
      SELECT string_agg(length(g)::text, ',' ORDER BY ord) INTO v_shape
        FROM unnest(v_groups) WITH ORDINALITY AS u(g, ord);
      IF v_shape IN ('10', '11', '3,3,4', '1,3,3,4', '3,7', '1,3,7', '6,4', '1,10')
         OR NOT EXISTS (SELECT 1 FROM unnest(v_groups) g WHERE length(g) <> 1)
      THEN
        v_phone := true;
        EXIT;
      END IF;
    END IF;
  END LOOP;
  IF NOT v_phone
     AND v_lower ~ '\y(?:call|text|phone|cell|mobile|my number|number is)\y[^0-9]{0,15}[0-9]{3}[-. ][0-9]{4}(?![0-9])'
  THEN
    v_phone := true;
  END IF;
  IF v_phone THEN
    v_kinds := v_kinds || 'phone'::text;
  END IF;

  -- Email.
  IF v_lower ~ '[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}'
     OR v_lower ~ ('[a-z0-9._%+-]+@(?:' || c_providers || ')\y')
  THEN
    v_kinds := v_kinds || 'email'::text;
  END IF;

  -- Link (emails removed first, so an email is not also a link).
  v_nolink := regexp_replace(v_cased, '[a-z0-9._%+-]+@[a-z0-9.-]+', ' ', 'gi');
  IF lower(v_nolink) ~ '(?:https?://|www\.)\S+'
     OR lower(v_nolink) ~ ('(?:^|[^a-z0-9_@])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:' || c_strong || ')\y')
     -- Case-sensitive on purpose: "done.Me and my brother" is a sentence.
     OR v_nolink ~ ('(?:^|[^A-Za-z0-9_@])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:' || c_word || ')\y')
     OR lower(v_nolink) ~ ('(?:^|[^a-z0-9_])(?:' || c_short || ')\y')
  THEN
    v_kinds := v_kinds || 'link'::text;
  END IF;

  RETURN v_kinds;
END;
$$;

COMMENT ON FUNCTION public.fn_application_contact_info_kinds(text) IS
  'Kinds of contact details (phone, email, link) in an offer message. Mirrors findContactInfo in lib/utils/application-message-rules.ts (#1078).';

CREATE OR REPLACE FUNCTION public.fn_bounty_requests_message_rules()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER  -- the detector is not executable by app roles
SET search_path = public, pg_temp
AS $$
DECLARE
  v_kinds text[];
BEGIN
  IF NEW.message IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.message IS NOT DISTINCT FROM OLD.message THEN
    RETURN NEW;
  END IF;

  v_kinds := public.fn_application_contact_info_kinds(NEW.message);
  IF cardinality(v_kinds) > 0 THEN
    RAISE EXCEPTION 'application_message_contact_info'
      USING ERRCODE = 'check_violation',
            DETAIL  = array_to_string(v_kinds, ','),
            HINT    = 'Remove phone numbers, email addresses and website links. You can share contact details once the poster chooses you.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS a01_bounty_requests_message_rules ON public.bounty_requests;
CREATE TRIGGER a01_bounty_requests_message_rules
  BEFORE INSERT OR UPDATE OF message ON public.bounty_requests
  FOR EACH ROW EXECUTE FUNCTION public.fn_bounty_requests_message_rules();

ALTER TABLE public.bounty_requests DROP CONSTRAINT IF EXISTS bounty_requests_message_length;
ALTER TABLE public.bounty_requests
  ADD CONSTRAINT bounty_requests_message_length
  CHECK (message IS NULL OR char_length(message) <= 1000);

COMMENT ON COLUMN public.bounty_requests.message IS
  'The hunter''s offer message: up to 1,000 characters, no phone numbers, emails or links (trigger a01_bounty_requests_message_rules).';

-- ── 2. Reward changes ────────────────────────────────────────────────────

-- Why the reward of p_bounty_id cannot move from its stored value to the new
-- one, or NULL when it can. Reads the row as stored (in a BEFORE UPDATE
-- trigger that is the pre-update row).
CREATE OR REPLACE FUNCTION public.fn_bounty_reward_block_reason(
  p_bounty_id uuid,
  p_new_amount numeric,
  p_new_is_for_honor boolean
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  b     record;
  v_old numeric;
  v_new numeric;
BEGIN
  SELECT id, status::text AS status, accepted_by, amount, is_for_honor
    INTO b
    FROM public.bounties
   WHERE id = p_bounty_id;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  IF b.accepted_by IS NOT NULL OR b.status IN ('in_progress', 'cancellation_requested', 'completed') THEN
    RETURN 'hired';
  END IF;
  IF b.status <> 'open' THEN
    RETURN 'not_open';
  END IF;

  IF EXISTS (SELECT 1 FROM public.wallet_transactions wt
              WHERE wt.bounty_id = b.id AND wt.type::text = 'escrow')
     OR EXISTS (SELECT 1 FROM public.bounty_payments bp WHERE bp.bounty_id = b.id)
     OR EXISTS (SELECT 1 FROM public.bounty_v3_funding bf WHERE bf.bounty_id = b.id)
  THEN
    RETURN 'funds_held';
  END IF;

  v_old := CASE WHEN COALESCE(b.is_for_honor, false) THEN 0 ELSE COALESCE(b.amount, 0) END;
  v_new := CASE WHEN COALESCE(p_new_is_for_honor, false) THEN 0 ELSE COALESCE(p_new_amount, 0) END;
  IF v_new < v_old AND EXISTS (
       SELECT 1 FROM public.bounty_requests r
        WHERE r.bounty_id = b.id AND r.status::text = 'pending')
  THEN
    RETURN 'lower_with_offers';
  END IF;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_bounties_guard_reward_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_reason text;
BEGIN
  IF NEW.amount IS NOT DISTINCT FROM OLD.amount
     AND NEW.is_for_honor IS NOT DISTINCT FROM OLD.is_for_honor
  THEN
    RETURN NEW;
  END IF;
  IF COALESCE(current_setting('bounty.allow_reward_change', true), '') = 'on' THEN
    RETURN NEW;
  END IF;

  v_reason := public.fn_bounty_reward_block_reason(OLD.id, NEW.amount, NEW.is_for_honor);
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'bounty_reward_locked: %', v_reason
      USING ERRCODE = 'check_violation',
            DETAIL  = v_reason,
            HINT    = CASE v_reason
                        WHEN 'hired' THEN 'A helper has been hired at this reward, so it can''t change.'
                        WHEN 'funds_held' THEN 'The money for this job is already held, so the reward can''t change.'
                        WHEN 'lower_with_offers' THEN 'People offered at the current reward. You can raise it, or lower it once you''ve answered their offers.'
                        ELSE 'This job has ended, so its reward can''t change.'
                      END;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS a01_bounties_guard_reward_change ON public.bounties;
CREATE TRIGGER a01_bounties_guard_reward_change
  BEFORE UPDATE OF amount, is_for_honor ON public.bounties
  FOR EACH ROW EXECUTE FUNCTION public.fn_bounties_guard_reward_change();

-- The existing funding guard (last defined in 20260915061000, identical on
-- production as of 2026-12-07) keeps everything except its offer freeze on
-- amount / is_for_honor, which the reward guard above now decides.
CREATE OR REPLACE FUNCTION public.fn_bounties_enforce_funding_before_work()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_has_funding  boolean;
BEGIN
  -- funding_mode is immutable. Otherwise the guard below could be sidestepped
  -- by first flipping the row back to 'at_post'.
  IF NEW.funding_mode IS DISTINCT FROM OLD.funding_mode THEN
    RAISE EXCEPTION 'bounty_funding_mode_is_immutable'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.payment_architecture_version IS DISTINCT FROM OLD.payment_architecture_version THEN
    RAISE EXCEPTION 'bounty_payment_architecture_version_is_immutable'
      USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1
    WHERE (
      COALESCE(NEW.payment_architecture_version, 1) = 1
      AND EXISTS (
        SELECT 1 FROM public.wallet_transactions wt
        WHERE wt.bounty_id = NEW.id
          AND wt.type      = 'escrow'
          AND wt.status    = 'completed'
      )
    ) OR (
      COALESCE(NEW.payment_architecture_version, 1) = 2
      AND EXISTS (
        SELECT 1 FROM public.bounty_payments bp
        WHERE bp.bounty_id = NEW.id
          AND bp.status IN ('authorized', 'captured', 'release_pending', 'refund_pending', 'released', 'refunded', 'canceled')
      )
    ) OR (
      COALESCE(NEW.payment_architecture_version, 1) = 3
      AND EXISTS (
        SELECT 1 FROM public.bounty_v3_funding bf
        WHERE bf.bounty_id = NEW.id
          AND bf.state IN ('authorized', 'awaiting_hunter_onboarding', 'capturing', 'released', 'expired', 'canceled')
      )
    )
  ) INTO v_has_funding;

  -- Price/terms freeze. Once escrow exists, release/refund settle against
  -- whatever was actually escrowed — true for a legacy at_post bounty exactly
  -- as much as a deferred at_accept one. Checked unconditionally, before the
  -- at_accept-only logic below, so it can never be skipped by funding_mode.
  IF v_has_funding THEN
    IF NEW.amount IS DISTINCT FROM OLD.amount THEN
      RAISE EXCEPTION 'bounty_amount_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.is_for_honor IS DISTINCT FROM OLD.is_for_honor THEN
      RAISE EXCEPTION 'bounty_honor_flag_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
    -- Trust-tier / ID-verification requirement freeze. A hunter applied or
    -- was accepted on the strength of this promise; it cannot be quietly
    -- withdrawn once money is on the line.
    IF NEW.requires_id_verified IS DISTINCT FROM OLD.requires_id_verified THEN
      RAISE EXCEPTION 'bounty_id_requirement_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.trust_tier IS DISTINCT FROM OLD.trust_tier THEN
      RAISE EXCEPTION 'bounty_trust_tier_locked_by_escrow'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF OLD.funding_mode <> 'at_accept' THEN
    RETURN NEW;
  END IF;

  -- Pre-escrow, at_accept only: whether the reward may change while people
  -- have offered is decided in ONE place, a01_bounties_guard_reward_change
  -- (fn_bounty_reward_block_reason, migration 20261207120000, #1078): it may
  -- go up (that only helps them), never down under a pending offer, and an
  -- offer already turned down does not freeze it. Until then this block froze
  -- it on any offer at all, so a poster could not even raise a reward a
  -- helper asked for. The rule moved; it was not dropped.

  -- THE invariant: no work state without funding. Unchanged, at_accept only.
  IF NEW.status::text IN ('in_progress', 'completed', 'cancellation_requested')
     AND NEW.status IS DISTINCT FROM OLD.status
     AND NEW.is_for_honor IS NOT TRUE
     AND COALESCE(NEW.amount, 0) > 0
     AND NOT v_has_funding
  THEN
    RAISE EXCEPTION 'bounty_not_funded'
      USING ERRCODE  = '23514',
            HINT     = 'Escrow must be reserved before this bounty can enter work. '
                       'Accept the hunter via fn_accept_bounty_request, which reserves '
                       'escrow in the same transaction.';
  END IF;

  IF NEW.accepted_by IS NOT NULL
     AND NEW.accepted_by IS DISTINCT FROM OLD.accepted_by
     AND NEW.is_for_honor IS NOT TRUE
     AND COALESCE(NEW.amount, 0) > 0
     AND NOT v_has_funding
  THEN
    RAISE EXCEPTION 'bounty_not_funded'
      USING ERRCODE = '23514',
            HINT    = 'A hunter cannot be assigned to an unfunded bounty.';
  END IF;

  RETURN NEW;
END;
$$;

-- What the poster's reward control may offer right now.
CREATE OR REPLACE FUNCTION public.rpc_bounty_reward_status(p_bounty_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid     uuid := auth.uid();
  b         record;
  v_min     numeric;
  v_pending integer;
  v_lock    text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '42501';
  END IF;
  SELECT id, COALESCE(poster_id, user_id) AS owner_id, amount, is_for_honor
    INTO b FROM public.bounties WHERE id = p_bounty_id;
  IF NOT FOUND OR b.owner_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'bounty_reward_not_owner' USING ERRCODE = '42501';
  END IF;

  SELECT minimum_amount INTO v_min FROM public.posting_policy_config WHERE id = true;
  v_min := COALESCE(v_min, 5);
  SELECT count(*) INTO v_pending FROM public.bounty_requests
   WHERE bounty_id = b.id AND status::text = 'pending';

  v_lock := CASE WHEN COALESCE(b.is_for_honor, false) THEN 'honor'
                 ELSE public.fn_bounty_reward_block_reason(b.id, COALESCE(b.amount, 0) + 1, false) END;

  RETURN jsonb_build_object(
    'amount',          b.amount,
    'minimum_amount',  v_min,
    'maximum_amount',  10000,
    'pending_offers',  v_pending,
    'locked_reason',   v_lock,
    'can_raise',       v_lock IS NULL AND COALESCE(b.amount, 0) < 10000,
    'can_lower',       v_lock IS NULL AND v_pending = 0 AND COALESCE(b.amount, 0) > v_min
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_set_bounty_reward(
  p_bounty_id uuid,
  p_amount numeric,
  p_expected_amount numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid    uuid := auth.uid();
  b        public.bounties%ROWTYPE;
  v_min    numeric;
  v_reason text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO b FROM public.bounties WHERE id = p_bounty_id FOR UPDATE;
  IF NOT FOUND OR COALESCE(b.poster_id, b.user_id) IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'bounty_reward_not_owner' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_account_active(v_uid);

  IF COALESCE(b.is_for_honor, false) THEN
    RAISE EXCEPTION 'bounty_reward_locked: honor' USING ERRCODE = 'check_violation', DETAIL = 'honor';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) OR p_amount > 10000 THEN
    RAISE EXCEPTION 'bounty_reward_invalid' USING ERRCODE = 'check_violation', DETAIL = 'invalid';
  END IF;
  SELECT minimum_amount INTO v_min FROM public.posting_policy_config WHERE id = true;
  v_min := COALESCE(v_min, 5);
  IF p_amount < v_min THEN
    RAISE EXCEPTION 'bounty_reward_below_minimum' USING ERRCODE = 'check_violation', DETAIL = v_min::text;
  END IF;
  -- The poster decided against the reward they were looking at.
  IF p_expected_amount IS NOT NULL AND b.amount IS DISTINCT FROM p_expected_amount THEN
    RAISE EXCEPTION 'bounty_reward_changed_elsewhere' USING ERRCODE = 'check_violation', DETAIL = b.amount::text;
  END IF;
  IF p_amount = b.amount THEN
    RETURN jsonb_build_object('amount', b.amount, 'previous_amount', b.amount, 'changed', false);
  END IF;

  v_reason := public.fn_bounty_reward_block_reason(b.id, p_amount, false);
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'bounty_reward_locked: %', v_reason USING ERRCODE = 'check_violation', DETAIL = v_reason;
  END IF;

  -- The guard trigger and the posting-policy trigger check this again.
  UPDATE public.bounties SET amount = p_amount WHERE id = b.id;

  RETURN jsonb_build_object('amount', p_amount, 'previous_amount', b.amount, 'changed', true);
END;
$$;

COMMENT ON FUNCTION public.rpc_set_bounty_reward(uuid, numeric, numeric) IS
  'Poster changes the reward of their open, unfunded, unhired job (#1078). Never lowers it under a pending offer.';

-- ── Grants (Supabase grants new functions to anon directly) ──────────────
REVOKE ALL ON FUNCTION public.fn_application_contact_info_kinds(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_bounty_requests_message_rules() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_bounty_reward_block_reason(uuid, numeric, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_bounties_guard_reward_change() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_bounty_reward_status(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_set_bounty_reward(uuid, numeric, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_bounty_reward_status(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_set_bounty_reward(uuid, numeric, numeric) TO authenticated;

COMMIT;
