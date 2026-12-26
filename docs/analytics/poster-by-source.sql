-- Posters by source: where new accounts came from and how far they got.
-- This file is the one source of the weekly numbers. Do not copy the query
-- elsewhere; change it here.
--
-- How to read it
--   * Use counts, not rates, while there are only about 14 posters a month.
--     One person moves signup_to_publish_pct by several points.
--   * observed_source = 'unknown' means the system looked and found no
--     evidence. It is an answer, not an error. The exception is people with no
--     marketing_attribution row at all: nothing looked. They are also shown as
--     'unknown', and signups_without_row counts them. If that column is close
--     to signups, recording is broken (see "Silent breakage alert" in
--     docs/MARKETING_ATTRIBUTION.md).
--   * Stripe is excluded on purpose. Coming back from Stripe Checkout used to
--     be recorded as a visit sent by checkout.stripe.com, so a stripe.com
--     source counts as 'unknown'.
--   * observed_source is what the system recorded. self_reported_source is what
--     the person said. They can disagree, and both are shown. Never merge them.
--     'no answer' means no row: never asked, skipped, or on an older app.
--     'dont_remember' is an answer, not a source.
--
-- Scope: external (not profiles.is_internal), active accounts created in the
-- last 30 days. Test bounties (bounties.is_test) are ignored. The funnel
-- columns count people, not bounties.
--
-- Do not use the view v_marketing_user_outcomes for this: it includes internal
-- accounts, treats wallet deposits as funding and measures "accepted" on the
-- helper side.
--
-- Run (read-only), or paste into the Supabase SQL editor:
--   node scripts/lib/ro-query.js --env=staging -f docs/analytics/poster-by-source.sql
-- Needs public.acquisition_self_reports (20261215140000_acquisition_self_reports.sql).
-- Tested by scripts/verify-attribution-report-alert-pglite.mjs.

with people as (
  select p.id, p.onboarding_completed, p.primary_role,
    a.user_id is null as no_row,
    case when a.user_id is null then 'unknown'
         when a.match_method = 'unattributed' or not a.attribution_reportable then 'unknown'
         when a.first_utm_source ~ 'stripe\.com$' then 'unknown'
         when a.first_utm_source = 'google-play' then 'play store (organic)'
         when a.first_utm_source is null then 'web direct'
         else a.first_utm_source end as observed_source,
    coalesce(s.source, 'no answer') as self_reported_source
  from public.profiles p
  left join public.marketing_attribution a on a.user_id = p.id
  left join public.acquisition_self_reports s on s.user_id = p.id
  where not p.is_internal and p.account_status = 'active'
    and p.created_at >= now() - interval '30 days'
), jobs as (
  select coalesce(b.poster_id, b.user_id) as uid, b.id, b.created_at,
    -- Funded = a completed wallet escrow or a captured card payment, the same
    -- rule as 'paid_in' in 20261129120000_participant_job_story.sql. A failed
    -- escrow attempt is also logged as payment.escrow_funded.
    bool_or((e.event_type = 'payment.escrow_funded' and e.metadata ->> 'ledger_status' = 'completed')
            or e.event_type = 'payment.record_captured') as funded,
    bool_or(e.event_type in ('application.accepted', 'bounty.accepted')) as claimed,
    bool_or(e.event_type = 'bounty.completed') as completed
  from public.bounties b
  left join public.bounty_events e on e.bounty_id = b.id
  where not coalesce(b.is_test, false)
  group by 1, 2, 3
), posters as (
  select uid, bool_or(funded) as funded, bool_or(claimed) as claimed,
    bool_or(completed) as completed,
    max(created_at) >= min(created_at) + interval '24 hours' as returned
  from jobs where uid is not null group by 1
)
select observed_source, self_reported_source,
  count(*) as signups,
  count(*) filter (where no_row) as signups_without_row,
  count(*) filter (where onboarding_completed) as onboarded,
  count(*) filter (where primary_role = 'poster') as chose_poster,
  count(uid) as published,
  count(*) filter (where funded) as funded,
  count(*) filter (where claimed) as claimed,
  count(*) filter (where completed) as completed,
  count(*) filter (where returned) as returned,
  round(100.0 * count(uid) / count(*), 1) as signup_to_publish_pct
from people left join posters on uid = id
group by observed_source, self_reported_source
order by signups desc, observed_source, self_reported_source;
