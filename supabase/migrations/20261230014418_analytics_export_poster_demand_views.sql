-- Poster-demand views for the PostHog warehouse sync (2026-12-30).
--
-- ALREADY APPLIED TO PRODUCTION on 2026-12-30 through the Supabase MCP
-- (schema_migrations version 20261230014418), before this file existed. This
-- file records exactly what ran so the repo matches production. It is
-- idempotent (CREATE OR REPLACE), so applying it to staging is safe.
--
-- Why: PostHog's Supabase source only synced bounties_v, bounty_events_v and
-- profiles_v, so poster acquisition (self-reports, ad attribution, clicks,
-- campaigns, outreach) could not be joined to product events or Stripe.
--
-- What changes: six read-only views in analytics_export, readable only by
-- posthog_reader. Left out on purpose: lead names, contact handles, lead
-- report links, notes, message summaries, IP hashes, user agents and
-- referrers' free text.
--
-- Apply order: after 20261124184705_analytics_export_posthog_reader.sql and
-- 20261229140000_outreach_leads.sql. No function deploy depends on it.
-- Rollback: supabase/rollbacks/production/20261230014418_analytics_export_poster_demand_views.down.sql

BEGIN;

CREATE OR REPLACE VIEW analytics_export.acquisition_self_reports_v
WITH (security_invoker = false) AS
SELECT user_id, source, surface, answered_at
FROM public.acquisition_self_reports;

CREATE OR REPLACE VIEW analytics_export.marketing_attribution_v
WITH (security_invoker = false) AS
SELECT user_id,
       first_click_id, first_campaign_id, first_creative_id,
       first_utm_source, first_utm_medium, first_utm_campaign, first_utm_content,
       first_touch_at,
       last_click_id, last_campaign_id, last_creative_id,
       last_utm_source, last_utm_campaign, last_touch_at,
       platform, match_method, match_confidence, attributed_at,
       device_os, web_distinct_id, attribution_reportable
FROM public.marketing_attribution;

CREATE OR REPLACE VIEW analytics_export.marketing_clicks_v
WITH (security_invoker = false) AS
SELECT click_id, creative_id, campaign_id,
       utm_source, utm_medium, utm_campaign, utm_content, utm_term,
       platform, landing_page, destination,
       device_type, os, country, region,
       clicked_at, matched_user_id, matched_at, match_method, match_confidence,
       posthog_distinct_id
FROM public.marketing_clicks;

CREATE OR REPLACE VIEW analytics_export.marketing_campaigns_v
WITH (security_invoker = false) AS
SELECT campaign_id, campaign_name, objective, audience, geography, sub_market,
       pillar, platform_mix, posting_window, creative_style, cta, headline,
       arc_id, arc_step, status, hypothesis, parent_campaign_id,
       launched_at, retired_at, created_at, updated_at
FROM public.marketing_campaigns;

CREATE OR REPLACE VIEW analytics_export.outreach_leads_v
WITH (security_invoker = false) AS
SELECT id, created_at, updated_at, lead_kind, market, task_category, found_via,
       contact_channel, status, profile_id, campaign_id, owner, is_test
FROM public.outreach_leads;

CREATE OR REPLACE VIEW analytics_export.outreach_touches_v
WITH (security_invoker = false) AS
SELECT id, lead_id, touched_at, direction, touch_kind, channel, campaign_id,
       utm_content, approved_by, outcome, created_at
FROM public.outreach_touches;

GRANT SELECT ON
  analytics_export.acquisition_self_reports_v,
  analytics_export.marketing_attribution_v,
  analytics_export.marketing_clicks_v,
  analytics_export.marketing_campaigns_v,
  analytics_export.outreach_leads_v,
  analytics_export.outreach_touches_v
TO posthog_reader;

REVOKE ALL ON
  analytics_export.acquisition_self_reports_v,
  analytics_export.marketing_attribution_v,
  analytics_export.marketing_clicks_v,
  analytics_export.marketing_campaigns_v,
  analytics_export.outreach_leads_v,
  analytics_export.outreach_touches_v
FROM anon, authenticated;

COMMIT;
