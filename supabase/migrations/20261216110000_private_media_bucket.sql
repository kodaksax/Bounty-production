-- A private bucket for files only the people involved may open (#1161): chat
-- photos, dispute evidence and completion proof.
--
-- They were uploaded to public buckets, where a link opens for anyone who has
-- it, forever. Here a file opens only through a signed link, and the database
-- decides who may ask for one.
--
-- Paths carry what the decision needs:
--
--   messages/<conversation id>/<uploader id>/<file>   people in the conversation
--   proofs/<bounty id>/<uploader id>/<file>           the poster
--   disputes/<bounty id>/<uploader id>/<file>         the poster, the hired
--                                                     helper, and whoever the
--                                                     dispute names
--
-- The uploader and admins can always open a file. Proof is not shown to a
-- helper hired later on the same job.
--
-- Uploading needs the matching role now, not just an account, and the third
-- part of the path must be your own id. An uploader can take a file back for
-- an hour (a slow upload that was reported as failed is removed that way);
-- after that it is part of the record of the job.
--
-- The app saves the link it gets at upload, signed for a week, so versions
-- that predate this still show new photos. Current versions ask for a fresh
-- one-hour link each time (lib/services/private-media.ts).
--
-- Not here: files already in the public buckets stay where they are until
-- scripts/ops/move-private-media.mjs moves them. Nothing uses this bucket
-- until an app version that uploads to it ships, so this can go first.
--
-- Rollback: supabase/rollbacks/{production,staging}/20261216110000_private_media_bucket.down.sql

BEGIN;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'private-media', 'private-media', false, 26214400,
  ARRAY[
     'image/jpeg', 'image/jpg', 'image/pjpeg', 'image/png', 'image/apng',
     'image/gif', 'image/webp', 'image/avif', 'image/heic', 'image/heif',
     'image/heic-sequence', 'image/heif-sequence', 'image/bmp',
     'image/x-ms-bmp', 'image/tiff', 'image/x-adobe-dng',
     'video/*',
     'audio/*',
     'application/pdf',
     'application/msword',
     'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
     'application/vnd.ms-excel',
     'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
     'application/vnd.ms-powerpoint',
     'application/vnd.openxmlformats-officedocument.presentationml.presentation',
     'application/vnd.oasis.opendocument.text',
     'application/vnd.oasis.opendocument.spreadsheet',
     'application/vnd.apple.pages',
     'application/vnd.apple.numbers',
     'application/vnd.apple.keynote',
     'application/x-iwork-pages-sffpages',
     'application/x-iwork-numbers-sffnumbers',
     'application/x-iwork-keynote-sffkey',
     'application/rtf', 'text/rtf', 'text/plain', 'text/csv',
     'application/zip', 'application/x-zip-compressed',
     'application/octet-stream'
  ]
)
ON CONFLICT (id) DO UPDATE
  SET public             = false,
      file_size_limit    = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;

-- The parts of a path, or no row when it is not one of the shapes above.
CREATE OR REPLACE FUNCTION public.fn_private_media_parts(p_name text)
RETURNS TABLE (kind text, scope_id uuid, uploader_id uuid)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT m[1], m[2]::uuid, m[3]::uuid
    FROM regexp_match(
      p_name,
      '^(messages|proofs|disputes)/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/[^/]+$'
    ) AS m
   WHERE m IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.can_read_private_media(p_name text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v     record;
BEGIN
  IF v_uid IS NULL THEN
    RETURN false;
  END IF;

  SELECT * INTO v FROM public.fn_private_media_parts(p_name);
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v.uploader_id = v_uid OR public.is_admin() THEN
    RETURN true;
  END IF;

  IF v.kind = 'messages' THEN
    -- The same rule that decides who reads the messages.
    RETURN public.is_user_participant(v.scope_id, v_uid);
  ELSIF v.kind = 'proofs' THEN
    RETURN EXISTS (
      SELECT 1 FROM public.bounties b
       WHERE b.id = v.scope_id AND b.poster_id = v_uid
    );
  END IF;

  -- disputes: the same people who can read dispute_evidence rows.
  RETURN EXISTS (
    SELECT 1 FROM public.bounties b
     WHERE b.id = v.scope_id AND v_uid IN (b.poster_id, b.accepted_by)
  ) OR EXISTS (
    SELECT 1 FROM public.bounty_disputes d
     WHERE d.bounty_id = v.scope_id AND v_uid IN (d.initiator_id, d.respondent_id)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.can_upload_private_media(p_name text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v     record;
BEGIN
  IF v_uid IS NULL THEN
    RETURN false;
  END IF;

  SELECT * INTO v FROM public.fn_private_media_parts(p_name);
  IF NOT FOUND OR v.uploader_id <> v_uid OR NOT public.is_account_active(v_uid) THEN
    RETURN false;
  END IF;

  IF v.kind = 'messages' THEN
    RETURN public.is_user_participant(v.scope_id, v_uid)
       AND NOT public.conversation_has_block(v.scope_id, v_uid);
  ELSIF v.kind = 'proofs' THEN
    RETURN EXISTS (
      SELECT 1 FROM public.bounties b
       WHERE b.id = v.scope_id AND b.accepted_by = v_uid
    );
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM public.bounties b
     WHERE b.id = v.scope_id AND v_uid IN (b.poster_id, b.accepted_by)
  ) OR EXISTS (
    SELECT 1 FROM public.bounty_disputes d
     WHERE d.bounty_id = v.scope_id AND v_uid IN (d.initiator_id, d.respondent_id)
  );
END;
$$;

-- Called from the policies below, which run as the signed-in caller.
REVOKE ALL ON FUNCTION public.fn_private_media_parts(text)   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.can_read_private_media(text)   FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_upload_private_media(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_private_media(text)   TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_upload_private_media(text) TO authenticated, service_role;

DROP POLICY IF EXISTS "Private media: people involved can open" ON storage.objects;
CREATE POLICY "Private media: people involved can open" ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'private-media' AND public.can_read_private_media(name));

DROP POLICY IF EXISTS "Private media: people involved can add" ON storage.objects;
CREATE POLICY "Private media: people involved can add" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'private-media' AND public.can_upload_private_media(name));

DROP POLICY IF EXISTS "Private media: uploader can take back for an hour" ON storage.objects;
CREATE POLICY "Private media: uploader can take back for an hour" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'private-media'
    AND owner = (SELECT auth.uid())
    AND created_at > now() - interval '1 hour'
  );

-- Proof pages (20261027120000): a reviewer can publish a consented photo from
-- either bucket. Only the list of known files and the path check change.
-- supabase/functions/proof-pages picks the bucket from the path.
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

  -- Every file this bounty already has, as storage paths: its own photos and
  -- older proof in bounty-attachments, proof sent since the private bucket in
  -- private-media (proofs/<bounty id>/<helper id>/<file>).
  SELECT string_agg(u, E'\n') INTO v_known FROM (
    SELECT substring(e->>'remoteUri' FROM '/storage/v1/object/public/bounty-attachments/(.+)$') AS u
      FROM public.completion_submissions s,
           jsonb_array_elements(CASE jsonb_typeof(s.proof_items)
                                  WHEN 'array' THEN s.proof_items
                                  WHEN 'string' THEN (s.proof_items #>> '{}')::jsonb
                                  ELSE '[]'::jsonb END) e
     WHERE s.bounty_id = p_bounty_id AND s.status = 'approved'
    UNION ALL
    SELECT substring(COALESCE(e->>'remoteUri', e->>'url') FROM '/storage/v1/object/(?:sign|authenticated)/private-media/([^?#]+)')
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
       OR v_path !~* ('^(bounties|proofs)/' || p_bounty_id::text || '/[A-Za-z0-9._/ -]+\.(jpe?g|png|webp)$')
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
