-- 026: a closed budget cycle is fully locked.
-- budget_can_edit now also requires the cycle to be open, so once a cycle's
-- status is set to 'closed' no cost centre can be edited via RLS — regardless
-- of approval status or compiler role. Re-open the cycle (status = 'open') to unlock.
create or replace function budget_can_edit(cyc bigint, cc bigint)
returns boolean language sql stable security definer set search_path = public as
$$
  select budget_is_compiler(cc)
     and not budget_cc_locked(cyc, cc)
     and exists (select 1 from budget_cycles where id = cyc and status = 'open')
$$;
