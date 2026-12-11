-- Prod check: no release of hold_min_amount or more, within
-- fast_release_minutes of funding, went out without a person approving it.
-- Read-only. EXPECTED: zero rows. Covers everything since the migration.
--
-- v1: the release row against the escrow row it paid out.
-- v2/v3: the transfer against when the money was taken (v2: the charge, from
--        payment_radar_outcomes, else the payment row; v3: authorization).
-- Admin dispute resolutions are excluded: an admin decided those.
WITH c AS (SELECT * FROM public.release_review_config),
released AS (
  SELECT 'v1' AS rail,
         r.bounty_id,
         abs(f.amount) AS gross,
         f.created_at AS funded_at,
         r.created_at AS released_at
    FROM public.wallet_transactions r
    JOIN LATERAL (
      SELECT e.amount, e.created_at FROM public.wallet_transactions e
       WHERE e.bounty_id = r.bounty_id AND e.type::text IN ('escrow', 'bounty_posted')
         AND e.status::text = 'completed'
       ORDER BY e.created_at DESC LIMIT 1) f ON true
   WHERE r.type::text = 'release' AND r.status::text = 'completed'
     AND NOT (r.metadata ? 'dispute_id')
  UNION ALL
  SELECT 'v2', p.bounty_id, p.amount,
         COALESCE((SELECT o.charge_created_at FROM public.payment_radar_outcomes o
                    WHERE o.stripe_charge_id = p.stripe_charge_id), p.created_at),
         p.updated_at
    FROM public.bounty_payments p
   WHERE p.stripe_transfer_id IS NOT NULL
  UNION ALL
  SELECT 'v3', v.bounty_id, v.amount_cents / 100.0, v.authorized_at,
         COALESCE(v.captured_at, v.updated_at)
    FROM public.bounty_v3_funding v
   WHERE v.stripe_transfer_id IS NOT NULL
)
SELECT x.rail, x.bounty_id, x.gross, x.funded_at, x.released_at,
       x.released_at - x.funded_at AS after_funding,
       q.status AS review_status
  FROM released x
  CROSS JOIN c
  LEFT JOIN public.release_reviews q ON q.bounty_id = x.bounty_id
 WHERE x.released_at >= c.live_since
   AND x.gross >= c.hold_min_amount
   AND (x.funded_at IS NULL
        OR x.released_at - x.funded_at <= make_interval(mins => c.fast_release_minutes))
   AND q.status IS DISTINCT FROM 'approved'
 ORDER BY x.released_at DESC;
