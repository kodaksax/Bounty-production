-- Review hold for listings from posters with no track record (2027-01-02).
--
-- Why: a listing whose moderation signals reach the queue level but not the
-- auto-flag level already stays out of pushes (fn_bounty_distribution_gate,
-- 'unresolved_signals'), but it stays in every hunter's feed, and hunters
-- apply to it, until a person reviews it by hand. For a poster with a track
-- record that is the right trade. For an account with none, the listing
-- should wait for a person before hunters can see it.
-- Separately, the two account-age signals (a high-value listing on the
-- poster's first day, several listings on the first day) were computed only
-- by the 10-minute sweep, so nothing could act on them for up to ten minutes
-- after the listing was posted.
--
-- Change:
--   1. New threshold row 'signal_score_new_poster', set to the existing queue
--      level. moderation_apply_signals uses it in place of 'signal_score' when
--      the poster has no track record (fn_poster_has_track_record: not an
--      internal account, and no completed job with another person, no ID
--      verification and no money held on this listing, the same facts as
--      fn_bounty_credibility_signals). The listing then takes the existing
--      auto-flag path unchanged:
--        * hidden from the feed, search and public views by
--          fn_bounty_moderation_visible; still visible to its poster, existing
--          applicants and admins; nothing is closed, cancelled or deleted;
--        * kept out of every push by fn_bounty_distribution_gate;
--        * open boards drop it through the visibility broadcast (20261223170000);
--        * a moderation alert (threshold_key 'signal_score_new_poster') is
--          delivered to admins by the next moderation-sweep run;
--        * an admin approval in the moderation queue releases it, and the
--          approval sticks unless a new kind of signal appears (as today).
--      Setting enabled = false on the threshold row turns the hold off with
--      no deploy; the regular auto-flag threshold is untouched.
--   2. moderation_scan_new_poster(bounty) returns the two account-age signals
--      with the same shapes and the same threshold row as run_moderation_sweep,
--      and trg_moderation_scan_bounty adds them when a listing is written, so
--      the hold applies the moment it is posted. run_moderation_sweep is
--      unchanged and keeps re-applying them.
--
-- Pushes and emails: every path that tells helpers about a listing (radius,
-- ZIP and service-area pushes at insert, the liquidity escalation, the closure
-- digest) already asks fn_bounty_distribution_gate, which refuses a flagged
-- listing. At insert this relies on AFTER triggers firing in name order:
-- moderation_scan_bounty runs before trg_bounties_notify_*, so the pushes see
-- the hold. Keep that order if any of these triggers is renamed. The only
-- email sent at insert goes to the poster.
--
-- moderation_apply_signals and trg_moderation_scan_bounty below are
-- production's definitions as of 2027-01-02 (matched by md5 of
-- pg_get_functiondef), changed only where marked "review hold".
--
-- Scope: listings written after this is applied, and listings the sweep
-- re-scans (created in the last 7 days). Listings already flagged or approved,
-- and listings whose poster has a track record, are not affected. No existing
-- row is changed; the only write is the new threshold row.
--
-- Apply order: no Edge Function or app change depends on this; independent of
-- the other pending migrations.
--
-- Rollback: supabase/rollbacks/production/20270102090000_new_poster_listing_review_hold.down.sql
-- restores both function bodies exactly, drops the two helpers and deletes the
-- threshold row. Listings already held stay held until an admin acts.

BEGIN;

INSERT INTO public.moderation_alert_thresholds
  (key, description, comparator, threshold_value, window_minutes, severity, enabled)
SELECT 'signal_score_new_poster',
       'Summed signal weight that holds a listing for review when its poster has no track record (no completed job, not ID-verified, no money held on it)',
       'gte', t.threshold_value, NULL, 'high', true
FROM (SELECT 2::numeric AS threshold_value) t  -- the queue level used by moderation_apply_signals and the distribution gate
ON CONFLICT (key) DO NOTHING;

-- True when the poster of this listing has a track record: an internal
-- account, or any credibility signal other than a human approval of this
-- listing (that one is handled by the moderation state itself).
CREATE OR REPLACE FUNCTION public.fn_poster_has_track_record(p_bounty_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
           SELECT 1 FROM public.bounties b
           JOIN public.profiles p ON p.id = COALESCE(b.poster_id, b.user_id)
           WHERE b.id = p_bounty_id AND COALESCE(p.is_internal, false))
      OR cardinality(array_remove(public.fn_bounty_credibility_signals(p_bounty_id), 'human_approved')) > 0;
$function$;
REVOKE ALL ON FUNCTION public.fn_poster_has_track_record(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_poster_has_track_record(uuid) FROM anon, authenticated;

-- The account-age signals of run_moderation_sweep, for one listing, at write
-- time. Keep the shapes in step with run_moderation_sweep.
CREATE OR REPLACE FUNCTION public.moderation_scan_new_poster(p_bounty_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_b     record;
  v_nt    numeric;
  v_posts integer;
  v_out   jsonb := '[]'::jsonb;
BEGIN
  SELECT b.amount, b.is_for_honor, b.created_at,
         COALESCE(b.poster_id, b.user_id) AS poster_id,
         p.created_at AS poster_created_at
    INTO v_b
  FROM public.bounties b
  JOIN public.profiles p ON p.id = COALESCE(b.poster_id, b.user_id)
  WHERE b.id = p_bounty_id;
  IF NOT FOUND THEN
    RETURN v_out;
  END IF;

  SELECT threshold_value INTO v_nt
    FROM public.moderation_alert_thresholds WHERE key = 'new_account_value' AND enabled;

  -- high-value listing from an account < 24h old
  IF v_nt IS NOT NULL AND NOT COALESCE(v_b.is_for_honor, false)
     AND COALESCE(v_b.amount, 0) >= v_nt
     AND v_b.created_at < v_b.poster_created_at + interval '24 hours' THEN
    v_out := v_out || jsonb_build_object(
      'type', 'new_account_high_value', 'severity', 'medium', 'weight', 2,
      'evidence', jsonb_build_object('amount', v_b.amount,
        'account_age_hours', round(extract(epoch FROM v_b.created_at - v_b.poster_created_at) / 3600.0, 1)));
  END IF;

  -- new account (< 24h old) that has already posted more than once
  IF v_b.poster_created_at >= now() - interval '24 hours' THEN
    SELECT count(*) INTO v_posts
    FROM public.bounties d
    WHERE COALESCE(d.poster_id, d.user_id) = v_b.poster_id;

    IF v_posts > 1 THEN
      v_out := v_out || jsonb_build_object(
        'type', 'new_account_multi_post', 'severity', 'medium', 'weight', 2,
        'evidence', jsonb_build_object('post_count', v_posts,
          'account_age_hours', round(extract(epoch FROM now() - v_b.poster_created_at) / 3600.0, 1)));
    END IF;
  END IF;

  RETURN v_out;
END;
$function$;
REVOKE ALL ON FUNCTION public.moderation_scan_new_poster(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.moderation_scan_new_poster(uuid) FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.moderation_apply_signals(p_bounty_id uuid, p_signals jsonb, p_source text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_source    text := coalesce(p_source, 'content');
  v_sig       jsonb;
  v_types     text[] := ARRAY(
                 SELECT jsonb_array_elements(coalesce(p_signals, '[]'::jsonb)) ->> 'type');
  v_score     numeric;
  v_state     text;
  v_threshold numeric;
  v_reason    text;
  v_poster    uuid;
  v_new_types text[];   -- anti-scam
  v_hold      numeric;  -- review hold
  v_is_hold   boolean := false;  -- review hold
BEGIN
  IF p_bounty_id IS NULL OR p_signals IS NULL THEN
    RETURN;
  END IF;

  -- anti-scam: signal types not already recorded for this listing.
  v_new_types := ARRAY(
    SELECT DISTINCT t FROM unnest(v_types) t
    WHERE NOT EXISTS (SELECT 1 FROM public.moderation_signals s
                      WHERE s.bounty_id = p_bounty_id AND s.signal_type = t));

  -- Drop signals of this source that the fresh scan no longer reports (e.g. the
  -- poster edited the spam out), then upsert the current set.
  DELETE FROM public.moderation_signals
  WHERE bounty_id = p_bounty_id
    AND source = v_source
    AND (v_types IS NULL OR NOT (signal_type = ANY (v_types)));

  FOR v_sig IN SELECT * FROM jsonb_array_elements(p_signals)
  LOOP
    INSERT INTO public.moderation_signals
      (bounty_id, signal_type, severity, weight, source, evidence, detected_at)
    VALUES (
      p_bounty_id,
      v_sig ->> 'type',
      coalesce(v_sig ->> 'severity', 'low'),
      coalesce((v_sig ->> 'weight')::numeric, 1),
      v_source,
      coalesce(v_sig -> 'evidence', '{}'::jsonb),
      now()
    )
    ON CONFLICT (bounty_id, signal_type) DO UPDATE SET
      severity    = EXCLUDED.severity,
      weight      = EXCLUDED.weight,
      source      = EXCLUDED.source,
      evidence    = EXCLUDED.evidence,
      detected_at = now();
  END LOOP;

  SELECT coalesce(sum(weight), 0) INTO v_score
  FROM public.moderation_signals WHERE bounty_id = p_bounty_id;

  -- A single low-weight signal (e.g. a terse description) is recorded but is
  -- not on its own queue-worthy: only surface a listing once its signals
  -- corroborate (score >= 2) or an admin has already acted on it.
  IF v_score < 2 AND NOT EXISTS (
    SELECT 1 FROM public.bounty_moderation WHERE bounty_id = p_bounty_id
  ) THEN
    RETURN;
  END IF;

  INSERT INTO public.bounty_moderation (bounty_id, state, signal_score)
  VALUES (p_bounty_id, 'active', v_score)
  ON CONFLICT (bounty_id) DO UPDATE SET signal_score = v_score, updated_at = now();

  SELECT state INTO v_state FROM public.bounty_moderation WHERE bounty_id = p_bounty_id;

  SELECT threshold_value INTO v_threshold
  FROM public.moderation_alert_thresholds WHERE key = 'signal_score' AND enabled;

  -- review hold: a poster with no track record is held for review at a lower
  -- score. Same flag path as below; only the threshold differs.
  SELECT threshold_value INTO v_hold
  FROM public.moderation_alert_thresholds WHERE key = 'signal_score_new_poster' AND enabled;
  IF v_hold IS NOT NULL AND v_score >= v_hold
     AND (v_threshold IS NULL OR v_hold < v_threshold)
     AND NOT public.fn_poster_has_track_record(p_bounty_id) THEN
    v_threshold := v_hold;
    v_is_hold   := true;
  END IF;

  -- anti-scam: an approval only covers the evidence the reviewer saw. Signals
  -- the sweep re-applies unchanged must not undo it; a new signal type must.
  IF v_state = 'approved' AND cardinality(v_new_types) = 0 THEN
    RETURN;
  END IF;

  -- Auto-flag: active/approved -> flagged only. Never hide, never remove,
  -- never touch the poster's account.
  IF v_threshold IS NOT NULL AND v_score >= v_threshold
     AND public.moderation_transition_allowed(v_state, 'flagged', 'system') THEN

    SELECT string_agg(signal_type, ', ' ORDER BY weight DESC, signal_type)
      INTO v_reason
    FROM public.moderation_signals WHERE bounty_id = p_bounty_id;

    UPDATE public.bounty_moderation SET
      state          = 'flagged',
      auto_flagged   = true,
      flagged_at     = now(),
      flagged_reason = left(CASE WHEN v_is_hold THEN 'Held for review (new poster): '  -- review hold
                                 ELSE 'Auto-flagged: ' END || coalesce(v_reason, 'signals'), 500),
      updated_at     = now()
    WHERE bounty_id = p_bounty_id;

    INSERT INTO public.bounty_moderation_events
      (bounty_id, from_state, to_state, actor, reason, metadata)
    VALUES (
      p_bounty_id, v_state, 'flagged', 'system',
      CASE WHEN v_is_hold THEN 'review hold: ' ELSE '' END  -- review hold
        || 'signal_score ' || round(v_score, 1) || ' >= ' || v_threshold,
      jsonb_build_object('signal_score', v_score, 'signals', v_reason, 'new_signal_types', v_new_types,
                         'review_hold', v_is_hold));

    SELECT coalesce(poster_id, user_id) INTO v_poster
    FROM public.bounties WHERE id = p_bounty_id;

    INSERT INTO public.moderation_alerts
      (alert_key, threshold_key, bounty_id, poster_id, severity, summary, detail)
    VALUES (
      'signal_score:' || p_bounty_id::text || ':' || to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDD'),
      CASE WHEN v_is_hold THEN 'signal_score_new_poster' ELSE 'signal_score' END,  -- review hold
      p_bounty_id, v_poster, 'high',
      CASE WHEN v_is_hold
           THEN 'Listing held for review (poster has no track record): signals scored '
           ELSE 'Listing auto-flagged: content signals scored ' END
        || round(v_score, 1) || ' (' || coalesce(v_reason, '') || ').',
      jsonb_build_object('signal_score', v_score, 'threshold', v_threshold, 'signals', v_reason,
                         'review_hold', v_is_hold))
    ON CONFLICT (alert_key) DO NOTHING;

  -- anti-scam: below the flag threshold, new evidence after an approval
  -- returns the listing to 'active' so the distribution gate weighs it again.
  ELSIF v_state = 'approved'
        AND public.moderation_transition_allowed(v_state, 'active', 'system') THEN
    UPDATE public.bounty_moderation SET state = 'active', updated_at = now()
    WHERE bounty_id = p_bounty_id;

    INSERT INTO public.bounty_moderation_events
      (bounty_id, from_state, to_state, actor, reason, metadata)
    VALUES (
      p_bounty_id, 'approved', 'active', 'system',
      'new signals after approval: ' || array_to_string(v_new_types, ', '),
      jsonb_build_object('signal_score', v_score, 'new_signal_types', v_new_types));
  END IF;

EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'moderation_apply_signals suppressed error for %: %', p_bounty_id, SQLERRM;
END;
$function$;

CREATE OR REPLACE FUNCTION public.trg_moderation_scan_bounty()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_signals jsonb;
BEGIN
  v_signals := public.moderation_scan_content(NEW.title, NEW.description);

  -- "for-honor" listing whose title still carries a price with the digits
  -- immediately before the $ ("45$", "51$", "60$") -- the exact shape of
  -- every confirmed off-escrow-payment listing to date. Deliberately NOT
  -- the standard "$45" order: a legitimate for-honor post ("What Would You
  -- Buy for $1?") uses that order and must not be flagged.
  IF COALESCE(NEW.is_for_honor, false) AND lower(NEW.title) ~ '\y[0-9]+\$' THEN
    v_signals := v_signals || jsonb_build_object(
      'type', 'honor_listing_with_price', 'severity', 'high', 'weight', 3.0,
      'evidence', jsonb_build_object('title', NEW.title));
  END IF;

  -- anti-scam: details hidden in images.
  v_signals := v_signals
    || public.moderation_scan_attachments(NEW.description, NEW.attachments, NEW.attachments_json);

  -- review hold: the account-age signals, at write time rather than on the
  -- next sweep, so a hold can apply before the listing reaches the feed.
  v_signals := v_signals || public.moderation_scan_new_poster(NEW.id);

  PERFORM public.moderation_apply_signals(NEW.id, v_signals, 'content');
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'moderation: scan trigger suppressed error for %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$function$;

COMMIT;
