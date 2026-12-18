-- Rollback for 20261216100000_attachment_buckets_uploader_only_listing.sql (production).
--
-- This makes every attachment file name listable again, signed out included.
-- Only for an upload problem that cannot be fixed forward: if uploads are
-- being refused for their file type, run just the storage.buckets UPDATE.

BEGIN;

DROP POLICY IF EXISTS "Uploaders can read their own attachments" ON storage.objects;
DROP POLICY IF EXISTS "Anyone can read bounty attachments" ON storage.objects;
DROP POLICY IF EXISTS "Users can read attachments" ON storage.objects;

CREATE POLICY "Anyone can read bounty attachments" ON storage.objects
  FOR SELECT TO public
  USING (bucket_id = 'bounty-attachments');

CREATE POLICY "Users can read attachments" ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'attachments');

ALTER POLICY "Admins can read all feedback screenshots" ON storage.objects
  USING (
    bucket_id = 'feedback-screenshots'
    AND EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin')
  );

-- Only the list the migration wrote (no other list names this type).
UPDATE storage.buckets
   SET allowed_mime_types = NULL
 WHERE id IN ('bounty-attachments', 'attachments')
   AND 'application/x-iwork-keynote-sffkey' = ANY (allowed_mime_types);

COMMIT;
