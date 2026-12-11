-- composer template advance (2026-12-07): does a template tap start a bounty?
-- PostHog HogQL (execute-sql / SQL insight), read-only.
--
-- One row per template tap (post_chip_tapped) by an external user in the 14
-- days from RELEASE, followed through the same flow: same person and same
-- $session_id, after the tap (the composer has no flow id of its own).
--
--   reached_step2     post_step_completed step_index 1 after the tap
--   advance_trigger   'template' = the tap advanced on its own (this change);
--                     'next' = a Next tap; NULL on builds without the change
--   reached_step3     post_step_completed step_index 2 (Location done; the
--                     payment step is step 3)
--   published         bounty_published after the tap
--   details_source    on bounty_published: template_example (published the
--                     example unedited), template_edited or typed
--   first_exit        exit_method of the first post_step_abandoned after the
--                     tap, when the flow was left before publishing
--   left_by_swipe     a $screen with navigation_source 'swipe' within 60 s of
--                     the tap: the tab pager was swiped (only builds with this
--                     change say 'swipe'; older ones say 'tab' for both)
--
-- Set RELEASE (4 places) to when the build or OTA update carrying the change
-- went out, and compare app_version: taps on older builds don't have it.
-- External = person.properties.is_internal not true; accounts excluded from
-- funnel analysis go in the NOT IN list, kept outside this public repo.
--
-- Baselines from this query's joins (no exclusion list), by people:
--   2026-09-15..10-25 (a template tap advanced; no details asked):
--     48 taps by 35 people; 32 people reached step 2, 8 published.
--   2026-10-26..12-05 (2.1.4/2.2.4: tap stays on step 1, 20-letter rule):
--     48 taps by 31 people; 6 reached step 2, 5 published.
--   2026-12-06..12-07 (2.2.4 + first day of Android 2.2.5 with #1065):
--     16 taps by 9 people; 1 reached step 2, 0 published.

SELECT
  t.tapped_at,
  t.person_id,
  t.template_id,
  t.app_version,
  t.os,
  countIf(c.step = 1) > 0 AS reached_step2,
  anyIf(c.advance_trigger, c.step = 1) AS advance_trigger,
  countIf(c.step = 2) > 0 AS reached_step3,
  -- An unmatched LEFT JOIN row holds defaults (epoch, ''), not NULL.
  countIf(p.published_at >= t.tapped_at) > 0 AS published,
  anyIf(p.details_source, p.published_at >= t.tapped_at) AS details_source,
  argMinIf(a.exit_method, a.left_at, a.left_at >= t.tapped_at) AS first_exit,
  countIf(s.nav = 'swipe') > 0 AS left_by_swipe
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
    AND timestamp >= toDateTime('RELEASE')                       -- e.g. '2026-12-10 00:00:00'
    AND timestamp < toDateTime('RELEASE') + INTERVAL 14 DAY
    AND coalesce(toString(person.properties.is_internal), 'false') NOT IN ('true', '1')
    AND toString(person_id) NOT IN ('')                          -- excluded person_ids
) AS t
LEFT JOIN (
  SELECT person_id, timestamp AS done_at, toString(properties.$session_id) AS session_id,
    toInt(properties.step_index) AS step, toString(properties.advance_trigger) AS advance_trigger
  FROM events
  WHERE event = 'post_step_completed'
    AND timestamp >= toDateTime('RELEASE') AND timestamp < toDateTime('RELEASE') + INTERVAL 15 DAY
) AS c
  ON c.person_id = t.person_id AND c.session_id = t.session_id AND c.done_at >= t.tapped_at
LEFT JOIN (
  SELECT person_id, timestamp AS published_at, toString(properties.$session_id) AS session_id,
    toString(properties.details_source) AS details_source
  FROM events
  WHERE event = 'bounty_published'
    AND timestamp >= toDateTime('RELEASE') AND timestamp < toDateTime('RELEASE') + INTERVAL 15 DAY
) AS p
  ON p.person_id = t.person_id AND p.session_id = t.session_id AND p.published_at >= t.tapped_at
LEFT JOIN (
  SELECT person_id, timestamp AS left_at, toString(properties.$session_id) AS session_id,
    toString(properties.exit_method) AS exit_method
  FROM events
  WHERE event = 'post_step_abandoned'
    AND timestamp >= toDateTime('RELEASE') AND timestamp < toDateTime('RELEASE') + INTERVAL 15 DAY
) AS a
  ON a.person_id = t.person_id AND a.session_id = t.session_id AND a.left_at >= t.tapped_at
LEFT JOIN (
  SELECT person_id, timestamp AS seen_at, toString(properties.$session_id) AS session_id,
    toString(properties.navigation_source) AS nav
  FROM events
  WHERE event = '$screen'
    AND timestamp >= toDateTime('RELEASE') AND timestamp < toDateTime('RELEASE') + INTERVAL 15 DAY
) AS s
  ON s.person_id = t.person_id AND s.session_id = t.session_id
     AND s.seen_at >= t.tapped_at AND s.seen_at < t.tapped_at + INTERVAL 60 SECOND
GROUP BY t.tap_uuid, t.tapped_at, t.person_id, t.template_id, t.app_version, t.os
ORDER BY t.tapped_at
