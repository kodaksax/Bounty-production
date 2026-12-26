-- "Don't remember" becomes an answer to "How did you hear about Bounty?", in
-- place of the Skip button. Stored as 'dont_remember'.
--
-- Apply to staging and production BEFORE shipping the app update that offers
-- it. Until then that answer is refused (23514), logged and dropped.
--
-- Down: supabase/rollbacks/{staging,production}/20261226120000_acquisition_dont_remember.down.sql

begin;
alter table public.acquisition_self_reports
  drop constraint acquisition_self_reports_source_check;
alter table public.acquisition_self_reports
  add constraint acquisition_self_reports_source_check check (source in (
    'web_search','app_store','ai_assistant','instagram','facebook','tiktok',
    'reddit','nextdoor','flyer','friend','partner','other',
    'dont_remember'));
commit;
