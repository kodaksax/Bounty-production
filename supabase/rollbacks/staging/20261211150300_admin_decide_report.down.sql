-- DOWN for 20261211150300_admin_decide_report. Restores the direct admin
-- UPDATE path (policy as it was on 2026-12-11) and removes the guard and RPC.
-- reports.reviewed_by is kept: it holds who decided. Drop it by hand only if
-- you accept losing that.
BEGIN;
DROP FUNCTION IF EXISTS public.admin_decide_report(uuid, text, text);
DROP TRIGGER IF EXISTS trg_reports_guard_decision ON public.reports;
DROP FUNCTION IF EXISTS public.fn_reports_guard_decision();
DROP POLICY IF EXISTS reports_update_admin ON public.reports;
CREATE POLICY reports_update_admin ON public.reports
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_admin()));
-- ALTER TABLE public.reports DROP COLUMN IF EXISTS reviewed_by;
COMMIT;
