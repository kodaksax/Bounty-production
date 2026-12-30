-- Rollback for 20261230014418_analytics_export_poster_demand_views.sql.
-- Drops the six export views. The tables they read are untouched. Remove the
-- matching tables from PostHog's Supabase source first, or its sync will fail.
BEGIN;
DROP VIEW IF EXISTS analytics_export.outreach_touches_v;
DROP VIEW IF EXISTS analytics_export.outreach_leads_v;
DROP VIEW IF EXISTS analytics_export.marketing_campaigns_v;
DROP VIEW IF EXISTS analytics_export.marketing_clicks_v;
DROP VIEW IF EXISTS analytics_export.marketing_attribution_v;
DROP VIEW IF EXISTS analytics_export.acquisition_self_reports_v;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261230014418';
COMMIT;
