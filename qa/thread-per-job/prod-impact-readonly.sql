-- Thread per job: how many person messages could have been filed under the
-- wrong job. READ-ONLY; NOT RUN. Run only on the user's decision, e.g.
--   psql "$PROD_READONLY_URL" -f qa/thread-per-job/prod-impact-readonly.sql
-- (project xwlwqzzphmmhghiqvkeu). It writes nothing: the transaction is
-- READ ONLY and ends in ROLLBACK, and it touches no function or setting.
--
-- Counts person messages (what people send themselves: message_type text /
-- image / file, not the app's hire welcome — the same rule as
-- get_conversation_summaries, 20261125180000) sent in a job-tagged thread
-- whose poster–helper pair shares 2+ jobs (2+ distinct bounty_ids across their
-- 1:1 threads). Those are the messages whose thread can't be trusted to name
-- the job they were about. No message text is selected.

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '30s';

WITH dm AS (
  SELECT c.id, c.bounty_id,
         array_agg(cp.user_id ORDER BY cp.user_id) AS pair
  FROM   public.conversations c
  JOIN   public.conversation_participants cp ON cp.conversation_id = c.id
  WHERE  c.is_group = false
  GROUP  BY c.id, c.bounty_id
  HAVING count(*) = 2
),
pairs AS (
  SELECT pair, count(DISTINCT bounty_id) AS jobs
  FROM   dm
  WHERE  bounty_id IS NOT NULL
  GROUP  BY pair
  HAVING count(DISTINCT bounty_id) >= 2
),
person_msgs AS (
  SELECT m.id, m.created_at, dm.pair, dm.bounty_id
  FROM   public.messages m
  JOIN   dm    ON dm.id = m.conversation_id AND dm.bounty_id IS NOT NULL
  JOIN   pairs ON pairs.pair = dm.pair
  WHERE  m.message_type::text IN ('text', 'image', 'file')
    AND  m.deleted_at IS NULL
    AND  coalesce(m.text, '') !~ '^\s*Welcome! You''ve been selected for: '
)
SELECT
  (SELECT count(*) FROM pairs)                                        AS pairs_with_2plus_jobs,
  (SELECT count(*) FROM person_msgs)                                  AS person_msgs_in_their_job_threads,
  (SELECT count(DISTINCT pair) FROM person_msgs)                      AS pairs_with_such_messages,
  (SELECT count(*) FROM person_msgs WHERE created_at >= now() - interval '30 days') AS of_which_last_30_days,
  (SELECT min(created_at) FROM person_msgs)                           AS earliest,
  (SELECT max(created_at) FROM person_msgs)                           AS latest;

ROLLBACK;
