-- Rollback of admin_user_stats_earned_via_accepted_by: the definition live on
-- staging and production before it (20260826120000_add_admin_user_stats.sql),
-- which sums releases by the never-written receiver_id.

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
    -- "Completed" is counted from the hunter's side: the bounties this user
    -- actually finished. A poster's completed bounties are already covered by
    -- `posted`, and counting both under one label is what made the old
    -- placeholder numbers meaningless.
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
  earned as (
    -- Money released to the user as the receiving party.
    select t.receiver_id as id, sum(abs(t.amount)) as total
    from public.wallet_transactions t
    where t.receiver_id = any(p_user_ids)
      and t.type = 'release'
      and t.status = 'completed'
    group by t.receiver_id
  )
  select
    ids.id,
    coalesce(posted.n, 0)::bigint,
    coalesce(accepted.n, 0)::bigint,
    coalesce(completed.n, 0)::bigint,
    coalesce(spent.total, 0)::numeric,
    coalesce(earned.total, 0)::numeric
  from ids
  left join posted    on posted.id    = ids.id
  left join accepted  on accepted.id  = ids.id
  left join completed on completed.id = ids.id
  left join spent     on spent.id     = ids.id
  left join earned    on earned.id    = ids.id;
$$;

revoke all on function public.admin_user_stats(uuid[]) from public;
revoke all on function public.admin_user_stats(uuid[]) from anon;
revoke all on function public.admin_user_stats(uuid[]) from authenticated;
grant execute on function public.admin_user_stats(uuid[]) to service_role;
