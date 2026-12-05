-- post-when-chips: do posters who type their own job get past step 1?
-- PostHog HogQL (execute-sql / SQL insight), read-only.
--
-- One row per period: the 14 days before RELEASE and the 14 days after.
-- A "typed flow" is a composer visit whose first step-1 interaction
-- (post_field_focused, once per flow) was the title or details field, with
-- no template tap (post_chip_tapped) in the same session after it. Reached =
-- the same person and $session_id sent post_step_completed step_index 1
-- after the focus. The composer has no flow id of its own.
--
-- Set RELEASE (every place) to when the build or OTA update carrying the chips
-- went out. Split by app_version if older builds are still common: they
-- have no chips. After release, Search's "Post this" focuses the details on
-- open and that focus sends no post_field_focused, so a poster who types
-- straight away isn't counted here. Count those from bounty_started with
-- entry_point 'search_fallback' instead; the search_fallback columns only
-- show the ones who tapped a field.
--
-- External = person.properties.is_internal not true. Accounts excluded from
-- the funnel analysis (fraud) go in the NOT IN list; the list is kept
-- outside this public repo.

SELECT
  if(f.focused_at >= toDateTime('RELEASE'), 'after', 'before') AS period,
  count() AS typed_flows,
  uniq(f.person_id) AS people,
  countIf(f.reached) AS reached_step1,
  round(countIf(f.reached) / count(), 3) AS reached_rate,
  countIf(f.entry_point = 'search_fallback') AS search_fallback_flows,
  countIf(f.entry_point = 'search_fallback' AND f.reached) AS search_fallback_reached,
  countIf(f.when_chip_taps > 0) AS flows_with_when_chip,
  countIf(f.when_chip_taps > 0 AND f.reached) AS when_chip_reached
FROM (
  SELECT
    t.focus_uuid,
    t.person_id,
    t.focused_at,
    t.entry_point,
    countIf(d.done_at >= t.focused_at) > 0 AS reached,
    -- Taps after the focus, same session. The two joins multiply rows, so
    -- these are only compared with 0.
    countIf(c.event = 'post_chip_tapped' AND c.at >= t.focused_at) AS template_taps,
    countIf(c.event = 'post_when_chip_tapped' AND c.at >= t.focused_at) AS when_chip_taps
  FROM (
    SELECT
      uuid AS focus_uuid,
      person_id,
      timestamp AS focused_at,
      toString(properties.$session_id) AS session_id,
      toString(properties.entry_point) AS entry_point
    FROM events
    WHERE event = 'post_field_focused'
      AND toString(properties.field) IN ('title', 'description')
      AND timestamp >= toDateTime('RELEASE') - INTERVAL 14 DAY   -- e.g. '2026-12-08 00:00:00'
      AND timestamp < toDateTime('RELEASE') + INTERVAL 14 DAY
      AND coalesce(toString(person.properties.is_internal), 'false') NOT IN ('true', '1')
      AND toString(person_id) NOT IN ('')                        -- excluded person_ids
  ) AS t
  LEFT JOIN (
    SELECT person_id, timestamp AS done_at, toString(properties.$session_id) AS session_id
    FROM events
    WHERE event = 'post_step_completed'
      AND toInt(properties.step_index) = 1
      AND timestamp >= toDateTime('RELEASE') - INTERVAL 14 DAY
      AND timestamp < toDateTime('RELEASE') + INTERVAL 15 DAY
  ) AS d
    ON d.person_id = t.person_id AND d.session_id = t.session_id
  LEFT JOIN (
    SELECT person_id, event, timestamp AS at, toString(properties.$session_id) AS session_id
    FROM events
    WHERE event IN ('post_chip_tapped', 'post_when_chip_tapped')
      AND timestamp >= toDateTime('RELEASE') - INTERVAL 14 DAY
      AND timestamp < toDateTime('RELEASE') + INTERVAL 15 DAY
  ) AS c
    ON c.person_id = t.person_id AND c.session_id = t.session_id
  GROUP BY t.focus_uuid, t.person_id, t.focused_at, t.entry_point
) AS f
WHERE f.template_taps = 0
GROUP BY period
ORDER BY period DESC
