-- UX-03: every helper showed $0 earned.
--
-- admin_user_stats summed releases by wallet_transactions.receiver_id, which is
-- null on every ledger row. A release is now credited to the bounty's
-- accepted_by; the row's own user (the helper) only stands in when the bounty
-- is gone. v2 and v3 payments leave no wallet row, so their Stripe transfers
-- are counted from bounty_payments / bounty_v3_funding.
--
-- total_earned is NULL, not 0, when there is no release to add up, or when one
-- of them has no recorded net amount (a partial sum would read as the whole).
--
-- Read-only function: it moves no money and writes nothing. Access is
-- unchanged (service_role only, called by admin-profiles after its admin
-- check), so there is no is_admin() call inside: that caller has no user.
--
-- Down: supabase/rollbacks/{staging,production}/<same name>.down.sql restores
-- the previous body.

create or replace function public.admin_user_stats(p_user_ids uuid[])
returns table (
  user_id uuid,
  bounties_posted bigint,
  bounties_accepted bigint,
  bounties_completed bigint,
  total_spent numeric,
  total_earned numeric
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with ids as (
    select unnest(p_user_ids) as id
  ),
  posted as (
    select b.poster_id as id, count(*) as n
    from public.bounties b
    where b.poster_id = any(p_user_ids)
    group by b.poster_id
  ),
  accepted as (
    select b.accepted_by as id, count(*) as n
    from public.bounties b
    where b.accepted_by = any(p_user_ids)
    group by b.accepted_by
  ),
  completed as (
    -- Counted from the hunter's side: the bounties this user actually finished.
    select b.accepted_by as id, count(*) as n
    from public.bounties b
    where b.accepted_by = any(p_user_ids)
      and b.status = 'completed'
    group by b.accepted_by
  ),
  spent as (
    -- Money the user put in: escrow funded from their account.
    select t.user_id as id, sum(abs(t.amount)) as total
    from public.wallet_transactions t
    where t.user_id = any(p_user_ids)
      and t.type = 'escrow'
      and t.status = 'completed'
    group by t.user_id
  ),
  wallet_releases as (
    select t.bounty_id, coalesce(b.accepted_by, t.user_id) as id, abs(t.amount) as net
    from public.wallet_transactions t
    left join public.bounties b on b.id = t.bounty_id
    where t.type = 'release'
      and t.status = 'completed'
  ),
  releases as (
    select w.id, w.net
    from wallet_releases w
    where w.id = any(p_user_ids)
    union all
    select coalesce(b.accepted_by, bp.hunter_id), bp.amount - bp.platform_fee_amount
    from public.bounty_payments bp
    left join public.bounties b on b.id = bp.bounty_id
    where coalesce(b.accepted_by, bp.hunter_id) = any(p_user_ids)
      and bp.stripe_transfer_id is not null
      and bp.status in ('release_pending', 'released')
      and not exists (select 1 from wallet_releases w where w.bounty_id = bp.bounty_id)
    union all
    select coalesce(b.accepted_by, f.hunter_id), f.hunter_amount_cents / 100.0
    from public.bounty_v3_funding f
    left join public.bounties b on b.id = f.bounty_id
    where coalesce(b.accepted_by, f.hunter_id) = any(p_user_ids)
      and f.stripe_transfer_id is not null
      and f.state in ('capturing', 'released')
      and not exists (select 1 from wallet_releases w where w.bounty_id = f.bounty_id)
  ),
  earned as (
    select r.id, case when count(*) = count(r.net) then sum(r.net) end as total
    from releases r
    group by r.id
  )
  select
    ids.id,
    coalesce(posted.n, 0)::bigint,
    coalesce(accepted.n, 0)::bigint,
    coalesce(completed.n, 0)::bigint,
    coalesce(spent.total, 0)::numeric,
    earned.total::numeric
  from ids
  left join posted    on posted.id    = ids.id
  left join accepted  on accepted.id  = ids.id
  left join completed on completed.id = ids.id
  left join spent     on spent.id     = ids.id
  left join earned    on earned.id    = ids.id;
$$;

revoke all on function public.admin_user_stats(uuid[]) from public, anon, authenticated;
grant execute on function public.admin_user_stats(uuid[]) to service_role;
