-- Migration: #1078 review fixes for 20261207120000 (offer-message rules and reward changes)
-- Date: 2026-12-07
-- Rollback: supabase/rollbacks/production/20261207190000_offer_rules_review_fixes.down.sql
--
-- 1. fn_application_contact_info_kinds refused ordinary technical offers as
--    "website link": "ASP.NET", "VB.NET", "Socket.IO", and even "I know .NET
--    well" (the "example . com" rule glued " .NET" to the word before it).
--    Now an ALL-CAPS TLD is not a link, and a spaced dot is joined only with
--    spaces on both sides. Zero-width characters are written as escapes.
--    Mirrors lib/utils/application-message-rules.ts; shared fixture.
-- 2. fn_bounty_reward_block_reason counted ANY payment row as "money held"
--    (a failed card left a bounty_payments row and locked the reward with a
--    false reason). It now uses fn_bounty_funding_taken, the predicate moved
--    out of fn_bounties_enforce_funding_before_work, whose behaviour is
--    unchanged (it calls the same predicate).

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_bounty_funding_taken(
  p_bounty_id uuid,
  p_payment_architecture_version integer
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  -- Moved verbatim from fn_bounties_enforce_funding_before_work (git
  -- 20260915061000), so the funding guard and the reward guard share one
  -- definition of "money has been taken for this job".
  SELECT CASE COALESCE(p_payment_architecture_version, 1)
    WHEN 1 THEN EXISTS (
      SELECT 1 FROM public.wallet_transactions wt
      WHERE wt.bounty_id = p_bounty_id
        AND wt.type      = 'escrow'
        AND wt.status    = 'completed')
    WHEN 2 THEN EXISTS (
      SELECT 1 FROM public.bounty_payments bp
      WHERE bp.bounty_id = p_bounty_id
        AND bp.status IN ('authorized', 'captured', 'release_pending', 'refund_pending', 'released', 'refunded', 'canceled'))
    WHEN 3 THEN EXISTS (
      SELECT 1 FROM public.bounty_v3_funding bf
      WHERE bf.bounty_id = p_bounty_id
        AND bf.state IN ('authorized', 'awaiting_hunter_onboarding', 'capturing', 'released', 'expired', 'canceled'))
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION public.fn_application_contact_info_kinds(p_text text)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- Keep in step with lib/utils/application-message-rules.ts.
  -- Lower case or Capitalized only: "ASP.NET", "VB.NET", "Socket.IO" are not links.
  c_strong_cased constant text := 'com|Com|net|Net|org|Org|io|Io|ly|Ly|gg|Gg|xyz|Xyz|biz|Biz';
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
  v_cased := regexp_replace(v_cased, '[\u200B-\u200D\u2060\uFEFF]', '', 'g');
  FOR i IN 1..10 LOOP
    v_cased := regexp_replace(v_cased, '\y' || c_words[i] || '\y', (i - 1)::text, 'gi');
  END LOOP;
  v_cased := regexp_replace(v_cased, '\s*[[({<]\s*(?:at|@)\s*[])}>]\s*', '@', 'gi');
  v_cased := regexp_replace(v_cased, '\s*[[({<]\s*(?:dot|\.)\s*[])}>]\s*', '.', 'gi');
  v_cased := regexp_replace(v_cased, '\s+dot\s+', '.', 'gi');
  v_cased := regexp_replace(v_cased, '\s+at\s+(?=(?:' || c_providers || ')\.)', '@', 'gi');
  -- "example . com" (spaces on both sides), and "example .com" with the TLD
  -- in lower case (case-sensitive). Never "by 5. Net cost" or "I know .NET well".
  v_cased := regexp_replace(v_cased, '\s+\.\s+(?=(?:com|net|org)\y)', '.', 'gi');
  v_cased := regexp_replace(v_cased, '\s+\.(?=(?:com|net|org)\y)', '.', 'g');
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
     -- Case-sensitive: never an ALL-CAPS TLD ("ASP.NET").
     OR v_nolink ~ ('(?:^|[^A-Za-z0-9_@])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:' || c_strong_cased || ')\y')
     -- Case-sensitive on purpose: "done.Me and my brother" is a sentence.
     OR v_nolink ~ ('(?:^|[^A-Za-z0-9_@])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:' || c_word || ')\y')
     OR lower(v_nolink) ~ ('(?:^|[^a-z0-9_])(?:' || c_short || ')\y')
  THEN
    v_kinds := v_kinds || 'link'::text;
  END IF;

  RETURN v_kinds;
END;
$$;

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
  SELECT id, status::text AS status, accepted_by, amount, is_for_honor, payment_architecture_version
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

  -- The same test the funding guard uses, so a failed or abandoned payment
  -- row never reads as "money held".
  IF public.fn_bounty_funding_taken(b.id, b.payment_architecture_version) THEN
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

  v_has_funding := public.fn_bounty_funding_taken(NEW.id, NEW.payment_architecture_version);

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

REVOKE ALL ON FUNCTION public.fn_bounty_funding_taken(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_application_contact_info_kinds(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_bounty_reward_block_reason(uuid, numeric, boolean) FROM PUBLIC, anon, authenticated;

COMMIT;
