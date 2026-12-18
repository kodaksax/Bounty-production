-- Self-reported acquisition source: the answer to "How did you hear about
-- Bounty?" (audit ticket 1).
--
-- Why a table of its own: iPhone installs from App Store search carry no
-- referrer, so public.marketing_attribution cannot say where those people came
-- from. This is what the person SAID, not what was observed. Never merge it
-- into marketing_attribution and always label it self-reported in a report.
--
-- One row per user, and the first answer stands: the primary key refuses a
-- second insert, and there is no update or delete policy or grant.
--
-- Apply to staging and production BEFORE shipping the app update that asks the
-- question. Until then the app's insert fails, is logged and is dropped.
--
-- Down: supabase/rollbacks/{staging,production}/20261218120000_acquisition_self_reports.down.sql

create table public.acquisition_self_reports (
  user_id uuid primary key references auth.users(id) on delete cascade,
  source text not null check (source in (
    'web_search','app_store','ai_assistant','instagram','facebook','tiktok',
    'reddit','nextdoor','flyer','friend','partner','other')),
  surface text not null check (surface in ('onboarding','first_post','web')),
  answered_at timestamptz not null default now()
);
alter table public.acquisition_self_reports enable row level security;
revoke all on public.acquisition_self_reports from anon, authenticated;
grant select, insert on public.acquisition_self_reports to authenticated;
create policy self_report_insert on public.acquisition_self_reports
  for insert to authenticated with check (auth.uid() = user_id);
create policy self_report_read on public.acquisition_self_reports
  for select to authenticated using (auth.uid() = user_id);
-- No update or delete policy: the first answer stands.
