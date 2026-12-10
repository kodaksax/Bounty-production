-- COM-03 (policy part), Admin Operations Audit 2026-12-01.
--
-- feedback_reports and feature_requests carry admin SELECT / UPDATE / DELETE
-- policies written as
--     EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role = 'admin')
-- profiles.role is the dead column (NULL for every row, in staging and prod);
-- the admin claim lives in the GoTrue app_metadata that public.is_admin()
-- reads. So the policies matched nobody and no admin could read a bug report
-- or a feature request.
--
-- Switch the three admin policies on each table to (SELECT public.is_admin()).
-- The user-facing policies ("Users can create/view their own ...") are not
-- touched, and no policy is added to profiles, messages or conversations.
-- The admin policies move from role PUBLIC to authenticated: anon can never
-- be an admin, and is_admin() is not EXECUTE-granted to anon.
--
-- Verified against the live staging catalog on 2026-12-08 (pg_policies): all
-- six admin policies had the profiles.role = 'admin' predicate, as the audit
-- said.
--
-- Idempotent: DROP POLICY IF EXISTS + CREATE.
--
-- DOWN (restores the dead predicate exactly as 20260613 created it; only for
-- a rollback, it re-breaks admin access):
--   DROP POLICY IF EXISTS "Admins can view all feedback reports"   ON public.feedback_reports;
--   DROP POLICY IF EXISTS "Admins can update feedback reports"     ON public.feedback_reports;
--   DROP POLICY IF EXISTS "Admins can delete feedback reports"     ON public.feedback_reports;
--   CREATE POLICY "Admins can view all feedback reports"   ON public.feedback_reports FOR SELECT
--     USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'));
--   CREATE POLICY "Admins can update feedback reports"     ON public.feedback_reports FOR UPDATE
--     USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'));
--   CREATE POLICY "Admins can delete feedback reports"     ON public.feedback_reports FOR DELETE
--     USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'));
--   -- and the same three for public.feature_requests ("... feature requests").

BEGIN;

-- feedback_reports -----------------------------------------------------------
DROP POLICY IF EXISTS "Admins can view all feedback reports" ON public.feedback_reports;
DROP POLICY IF EXISTS "Admins can update feedback reports"   ON public.feedback_reports;
DROP POLICY IF EXISTS "Admins can delete feedback reports"   ON public.feedback_reports;

CREATE POLICY "Admins can view all feedback reports"
  ON public.feedback_reports FOR SELECT TO authenticated
  USING ((SELECT public.is_admin()));

CREATE POLICY "Admins can update feedback reports"
  ON public.feedback_reports FOR UPDATE TO authenticated
  USING ((SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_admin()));

CREATE POLICY "Admins can delete feedback reports"
  ON public.feedback_reports FOR DELETE TO authenticated
  USING ((SELECT public.is_admin()));

-- feature_requests -----------------------------------------------------------
DROP POLICY IF EXISTS "Admins can view all feature requests" ON public.feature_requests;
DROP POLICY IF EXISTS "Admins can update feature requests"   ON public.feature_requests;
DROP POLICY IF EXISTS "Admins can delete feature requests"   ON public.feature_requests;

CREATE POLICY "Admins can view all feature requests"
  ON public.feature_requests FOR SELECT TO authenticated
  USING ((SELECT public.is_admin()));

CREATE POLICY "Admins can update feature requests"
  ON public.feature_requests FOR UPDATE TO authenticated
  USING ((SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_admin()));

CREATE POLICY "Admins can delete feature requests"
  ON public.feature_requests FOR DELETE TO authenticated
  USING ((SELECT public.is_admin()));

COMMIT;
