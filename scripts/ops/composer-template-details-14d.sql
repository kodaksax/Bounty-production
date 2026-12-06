-- composer-template-details: did template taps get past step 1?
-- PostHog HogQL (execute-sql / SQL insight), read-only.
--
-- One row per template tap (post_chip_tapped) by an external user in the 14
-- days after release, with whether the same flow reached post_step_completed
-- step_index 1. "Same flow" = same person and same $session_id, after the
-- tap: the composer has no flow id of its own.
--
-- Set RELEASE (3 places) to when the build or OTA update carrying the change
-- went out. app_version tells taps on older builds apart: they don't have the
-- change, and their step-1 rows have no details_source.
--
-- External = person.properties.is_internal not true. Accounts excluded from
-- the funnel analysis (fraud) go in the NOT IN list; the list is kept outside
-- this public repo. With it, the baseline over 2026-11-26 00:00 to
-- 2026-12-03 00:00 is 7 taps by 4 people, 0 reached step 1. (Step 1's
-- completions carry no details_source before this release.)

SELECT
  t.tapped_at,
  t.person_id,
  t.template_id,
  t.app_version,
  t.os,
  countIf(d.done_at >= t.tapped_at) > 0 AS reached_step1,
  if(
    countIf(d.done_at >= t.tapped_at) > 0,
    dateDiff('second', t.tapped_at, minIf(d.done_at, d.done_at >= t.tapped_at)),
    NULL
  ) AS seconds_to_step1,
  anyIf(d.details_source, d.done_at >= t.tapped_at) AS details_source,
  anyIf(d.example_edited, d.done_at >= t.tapped_at) AS example_edited
FROM (
  SELECT
    uuid AS tap_uuid,
    person_id,
    timestamp AS tapped_at,
    toString(properties.$session_id) AS session_id,
    toString(properties.chip_id) AS template_id,
    toString(properties.$app_version) AS app_version,
    toString(properties.$os) AS os
  FROM events
  WHERE event = 'post_chip_tapped'
    AND timestamp >= toDateTime('RELEASE')                       -- e.g. '2026-12-05 00:00:00'
    AND timestamp < toDateTime('RELEASE') + INTERVAL 14 DAY
    AND coalesce(toString(person.properties.is_internal), 'false') NOT IN ('true', '1')
    AND toString(person_id) NOT IN ('')                          -- excluded person_ids
) AS t
LEFT JOIN (
  SELECT
    person_id,
    timestamp AS done_at,
    toString(properties.$session_id) AS session_id,
    toString(properties.details_source) AS details_source,
    toString(properties.example_edited) AS example_edited
  FROM events
  WHERE event = 'post_step_completed'
    AND toInt(properties.step_index) = 1
    AND timestamp >= toDateTime('RELEASE')
    AND timestamp < toDateTime('RELEASE') + INTERVAL 15 DAY
) AS d
  ON d.person_id = t.person_id AND d.session_id = t.session_id
GROUP BY t.tap_uuid, t.tapped_at, t.person_id, t.template_id, t.app_version, t.os
ORDER BY t.tapped_at
