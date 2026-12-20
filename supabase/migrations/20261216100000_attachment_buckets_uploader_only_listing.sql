-- Attachment buckets: object rows are readable through the storage API only by
-- their uploader (#1161).
--
-- `bounty-attachments` and `attachments` are public buckets, so a file is
-- served by its public URL (/storage/v1/object/public/...) without consulting
-- any policy. A SELECT policy on storage.objects for these buckets therefore
-- decides one thing only: who can LIST object names. That should be the person
-- who uploaded them. Existing image links keep working.
--
-- The uploader keeps SELECT on their own rows because upload(..., { upsert:
-- true }) (lib/services/storage-service.ts) and remove() both have to see the
-- row they write or delete. proof-pages and the admin functions use the
-- service role, which is not subject to these policies.
--
-- The policies being replaced were created in the dashboard and are named
-- differently on each environment, so they are found by what they do, not by
-- name. The migration stops, changing nothing, if one of them also covers a
-- bucket it was not written for.
--
-- Also here:
--   * The admin read of feedback screenshots moves from profiles.role to
--     is_admin(), like every other admin policy (20261209130000). That
--     migration covered the public schema only, so this one was left behind.
--   * Both buckets get a list of accepted file types. They accepted anything,
--     including HTML and SVG, from any signed-in account. Photos, video, audio
--     and the usual document types stay accepted, and so does
--     application/octet-stream, which is what the app sends when a picker
--     reports no type.
--
-- Moving chat photos, dispute evidence and completion proof to a private
-- bucket is a separate change: it needs an app update.
--
-- Rollback: supabase/rollbacks/{production,staging}/20261216100000_attachment_buckets_uploader_only_listing.down.sql

BEGIN;

DO $$
DECLARE
  r       record;
  v_other text;
BEGIN
  FOR r IN
    SELECT p.policyname, p.qual
      FROM pg_policies p
     WHERE p.schemaname = 'storage'
       AND p.tablename  = 'objects'
       AND p.permissive = 'PERMISSIVE'
       AND p.cmd        = 'SELECT'
       AND p.roles && ARRAY['public', 'anon', 'authenticated']::name[]
       AND p.qual ~ $re$'(bounty-attachments|attachments)'$re$
  LOOP
    SELECT string_agg(b.id, ', ')
      INTO v_other
      FROM storage.buckets b
     WHERE b.id NOT IN ('bounty-attachments', 'attachments')
       AND position(quote_literal(b.id) IN r.qual) > 0;

    IF v_other IS NOT NULL THEN
      RAISE EXCEPTION 'policy % also covers bucket(s) %: split it by hand before applying this migration',
        r.policyname, v_other;
    END IF;

    EXECUTE format('DROP POLICY %I ON storage.objects', r.policyname);
    RAISE NOTICE 'dropped storage.objects policy %', r.policyname;
  END LOOP;
END
$$;

CREATE POLICY "Uploaders can read their own attachments" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id IN ('bounty-attachments', 'attachments')
    AND owner = (SELECT auth.uid())
  );

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'storage' AND tablename = 'objects'
       AND policyname = 'Admins can read all feedback screenshots'
  ) THEN
    ALTER POLICY "Admins can read all feedback screenshots" ON storage.objects
      USING (bucket_id = 'feedback-screenshots' AND (SELECT public.is_admin()));
  END IF;
END
$$;

UPDATE storage.buckets
   SET allowed_mime_types = ARRAY[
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
 WHERE id IN ('bounty-attachments', 'attachments')
   AND allowed_mime_types IS NULL;

-- Nothing may be left that lets a client role read these buckets' rows without
-- an uploader condition: neither a policy naming them nor one with no bucket
-- condition at all.
DO $$
DECLARE
  v_leftover text;
BEGIN
  SELECT string_agg(p.policyname, ', ')
    INTO v_leftover
    FROM pg_policies p
   WHERE p.schemaname = 'storage'
     AND p.tablename  = 'objects'
     AND p.permissive = 'PERMISSIVE'
     AND p.cmd IN ('SELECT', 'ALL')
     AND p.roles && ARRAY['public', 'anon', 'authenticated']::name[]
     AND (p.qual ~ $re$'(bounty-attachments|attachments)'$re$ OR p.qual !~ 'bucket_id')
     AND p.qual !~ '\mowner(_id)?\M';

  IF v_leftover IS NOT NULL THEN
    RAISE EXCEPTION 'attachment buckets are still readable without an uploader condition: %', v_leftover;
  END IF;
END
$$;

COMMIT;
