-- Rollback for 20261216110000_private_media_bucket.sql (production).
--
-- The bucket and its files are kept: messages, disputes and submissions may
-- point at them. Reading stays allowed, so nothing already sent disappears.
-- What goes away is uploading to it, so publish an app version that uses the
-- public bucket first; otherwise new photos fail to upload.

BEGIN;

DROP POLICY IF EXISTS "Private media: people involved can add" ON storage.objects;
DROP POLICY IF EXISTS "Private media: uploader can take back for an hour" ON storage.objects;
DROP FUNCTION IF EXISTS public.can_upload_private_media(text);

CREATE OR REPLACE FUNCTION public.proof_admin_publish(
  p_bounty_id           uuid,
  p_photos              jsonb   DEFAULT '[]'::jsonb,
  p_include_testimonial boolean DEFAULT false,
  p_note                text    DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  p public.bounty_proofs%ROWTYPE;
  v_reasons text[];
  v_photo jsonb;
  v_path text;
  v_roles text[] := '{}';
  v_known text;
BEGIN
  IF NOT (public.is_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO p FROM public.bounty_proofs WHERE bounty_id = p_bounty_id FOR UPDATE;
  IF NOT FOUND OR p.consent_task IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'the poster has not agreed to share this bounty' USING ERRCODE = '22023';
  END IF;
  v_reasons := public.fn_proof_eligibility(p_bounty_id);
  IF cardinality(v_reasons) > 0 THEN
    RAISE EXCEPTION 'not eligible: %', array_to_string(v_reasons, ', ') USING ERRCODE = '22023';
  END IF;

  p_photos := COALESCE(p_photos, '[]'::jsonb);
  IF jsonb_typeof(p_photos) <> 'array' OR jsonb_array_length(p_photos) > 6 THEN
    RAISE EXCEPTION 'photos must be an array of at most 6' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_photos) > 0 AND NOT p.consent_photos THEN
    RAISE EXCEPTION 'the poster has not agreed to share photos' USING ERRCODE = '22023';
  END IF;

  -- Every file this bounty already has, as storage paths in bounty-attachments.
  SELECT string_agg(u, E'\n') INTO v_known FROM (
    SELECT substring(e->>'remoteUri' FROM '/storage/v1/object/public/bounty-attachments/(.+)$') AS u
      FROM public.completion_submissions s,
           jsonb_array_elements(CASE jsonb_typeof(s.proof_items)
                                  WHEN 'array' THEN s.proof_items
                                  WHEN 'string' THEN (s.proof_items #>> '{}')::jsonb
                                  ELSE '[]'::jsonb END) e
     WHERE s.bounty_id = p_bounty_id AND s.status = 'approved'
    UNION ALL
    SELECT substring(COALESCE(e->>'remoteUri', e->>'url', e->>'uri') FROM '/storage/v1/object/public/bounty-attachments/(.+)$')
      FROM public.bounties b,
           jsonb_array_elements(CASE jsonb_typeof(b.attachments_json)
                                  WHEN 'array' THEN b.attachments_json
                                  WHEN 'string' THEN (b.attachments_json #>> '{}')::jsonb
                                  ELSE '[]'::jsonb END) e
     WHERE b.id = p_bounty_id
  ) k WHERE u IS NOT NULL;

  FOR v_photo IN SELECT * FROM jsonb_array_elements(p_photos) LOOP
    v_path := v_photo->>'path';
    IF v_path IS NULL
       OR v_path !~* ('^bounties/' || p_bounty_id::text || '/[A-Za-z0-9._/ -]+\.(jpe?g|png|webp)$')
       OR v_path ~ '\.\.'
       OR position(E'\n' || v_path || E'\n' IN E'\n' || COALESCE(v_known, '') || E'\n') = 0 THEN
      RAISE EXCEPTION 'photo % is not a JPEG/PNG/WebP attached to this bounty', COALESCE(v_path, '(no path)') USING ERRCODE = '22023';
    END IF;
    IF COALESCE(v_photo->>'role', '') NOT IN ('before', 'after', 'completion') THEN
      RAISE EXCEPTION 'photo role must be before, after or completion' USING ERRCODE = '22023';
    END IF;
    IF char_length(btrim(COALESCE(v_photo->>'alt', ''))) NOT BETWEEN 8 AND 200 THEN
      RAISE EXCEPTION 'every photo needs alt text (8-200 characters) describing what it shows' USING ERRCODE = '22023';
    END IF;
    v_roles := v_roles || (v_photo->>'role');
  END LOOP;
  IF ('before' = ANY (v_roles)) <> ('after' = ANY (v_roles)) THEN
    RAISE EXCEPTION 'before and after photos must come as a pair; label a single photo "completion"' USING ERRCODE = '22023';
  END IF;

  UPDATE public.bounty_proofs SET
    published_at          = now(),
    reviewed_at           = now(),
    reviewed_by           = auth.uid(),
    review_note           = p_note,
    revoked_at            = NULL,
    revoked_by            = NULL,
    revoke_reason         = NULL,
    published_photos      = (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                                'path', x->>'path', 'role', x->>'role', 'alt', btrim(x->>'alt'))), '[]'::jsonb)
                               FROM jsonb_array_elements(p_photos) x),
    published_testimonial = CASE WHEN p_include_testimonial AND p.consent_testimonial THEN p.testimonial END,
    published_attribution = CASE WHEN p.attribution = 'first_name' THEN p.attribution_name END
  WHERE bounty_id = p_bounty_id;

  PERFORM public.record_bounty_event(
    'proof.published:' || p_bounty_id || ':' || extract(epoch FROM clock_timestamp())::text,
    'proof.published', 'proof_pages', p_bounty_id, auth.uid(), now(), NULL, NULL,
    jsonb_build_object('public_id', p.public_id, 'photos', jsonb_array_length(p_photos),
                       'testimonial', p_include_testimonial AND p.consent_testimonial));

  RETURN public.fn_proof_poster_state(p_bounty_id);
END;
$$;

REVOKE ALL ON FUNCTION public.proof_admin_publish(uuid, jsonb, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.proof_admin_publish(uuid, jsonb, boolean, text) TO service_role;

COMMIT;
