-- Rollback for 20270102090000_new_poster_listing_review_hold.sql.
-- Restores production's moderation_apply_signals and trg_moderation_scan_bounty
-- as of 2027-01-02 (md5 of pg_get_functiondef: 91fa4c31c0003a786d8b9a6d908d79f9
-- and 69243572c3dc017315c66b7b959c975f), then drops the two helpers and the
-- threshold row. Listings already held stay held (flagged) until an admin
-- approves or removes them; nothing here changes a listing.

BEGIN;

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
      flagged_reason = left('Auto-flagged: ' || coalesce(v_reason, 'signals'), 500),
      updated_at     = now()
    WHERE bounty_id = p_bounty_id;

    INSERT INTO public.bounty_moderation_events
      (bounty_id, from_state, to_state, actor, reason, metadata)
    VALUES (
      p_bounty_id, v_state, 'flagged', 'system',
      'signal_score ' || round(v_score, 1) || ' >= ' || v_threshold,
      jsonb_build_object('signal_score', v_score, 'signals', v_reason, 'new_signal_types', v_new_types));

    SELECT coalesce(poster_id, user_id) INTO v_poster
    FROM public.bounties WHERE id = p_bounty_id;

    INSERT INTO public.moderation_alerts
      (alert_key, threshold_key, bounty_id, poster_id, severity, summary, detail)
    VALUES (
      'signal_score:' || p_bounty_id::text || ':' || to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDD'),
      'signal_score', p_bounty_id, v_poster, 'high',
      'Listing auto-flagged: content signals scored ' || round(v_score, 1)
        || ' (' || coalesce(v_reason, '') || ').',
      jsonb_build_object('signal_score', v_score, 'threshold', v_threshold, 'signals', v_reason))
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

  PERFORM public.moderation_apply_signals(NEW.id, v_signals, 'content');
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'moderation: scan trigger suppressed error for %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$function$;

DROP FUNCTION IF EXISTS public.moderation_scan_new_poster(uuid);
DROP FUNCTION IF EXISTS public.fn_poster_has_track_record(uuid);

DELETE FROM public.moderation_alert_thresholds WHERE key = 'signal_score_new_poster';

COMMIT;
