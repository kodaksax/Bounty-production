-- Verification for the 2026-12-03 funnel report fixes
-- (docs/analytics/EVENT_TAXONOMY_CUTOVER.md, "Funnel report fixes").
--
-- Replace {RELEASE} with the time the app update went out (UTC), e.g.
-- '2026-12-05 18:00:00'. Phones still on an older bundle keep sending the old
-- events for a while, so `missing` falls towards 0 over the window;
-- `missing_after_update` must be 0 from the start: the event lacks the
-- property although the same person already sent one that has it.

-- 1. PostHog (HogQL): every composer_opened has entry_kind, every
--    payment_failed has flow, in the 7 days after release.
WITH updated AS (
  SELECT
    person_id,
    min(timestamp) AS since
  FROM events
  WHERE event IN ('composer_opened', 'payment_failed')
    AND timestamp >= toDateTime('{RELEASE}')
    AND timestamp < toDateTime('{RELEASE}') + INTERVAL 7 DAY
    AND (
      (event = 'composer_opened' AND coalesce(toString(properties.entry_kind), '') != '')
      OR (event = 'payment_failed' AND coalesce(toString(properties.flow), '') != '')
    )
  GROUP BY person_id
)
SELECT
  e.event AS event_name,
  count() AS events,
  countIf(coalesce(toString(if(e.event = 'composer_opened', e.properties.entry_kind, e.properties.flow)), '') = '') AS missing,
  -- an unmatched LEFT ANY JOIN gives since = 1970, not NULL
  countIf(
    u.since > toDateTime('2026-01-01')
    AND e.timestamp >= u.since
    AND coalesce(toString(if(e.event = 'composer_opened', e.properties.entry_kind, e.properties.flow)), '') = ''
  ) AS missing_after_update
FROM events AS e
LEFT ANY JOIN updated AS u ON u.person_id = e.person_id
WHERE e.event IN ('composer_opened', 'payment_failed')
  AND e.timestamp >= toDateTime('{RELEASE}')
  AND e.timestamp < toDateTime('{RELEASE}') + INTERVAL 7 DAY
GROUP BY event_name
ORDER BY event_name;

-- 1b. PostHog (HogQL): the values, to spot a typo or an unexpected bucket.
SELECT
  event AS event_name,
  coalesce(toString(if(event = 'composer_opened', properties.entry_kind, properties.flow)), '(missing)') AS value,
  count() AS events
FROM events
WHERE event IN ('composer_opened', 'payment_failed', 'payment_blocked')
  AND timestamp >= toDateTime('{RELEASE}')
  AND timestamp < toDateTime('{RELEASE}') + INTERVAL 7 DAY
GROUP BY event_name, value
ORDER BY event_name, events DESC;

-- 2a. PostHog (HogQL): persons flagged.
SELECT
  countIf(toString(properties.account_flagged) = 'true') AS flagged_persons,
  countIf(toString(properties.account_flagged) = 'false') AS unflagged_persons
FROM persons;

-- 2b. Supabase (prod): must equal flagged_persons above once the outbox has
--     drained (select count(*) from analytics_person_outbox where status <> 'sent' = 0).
select count(*) from profiles where account_status in ('suspended', 'banned');
