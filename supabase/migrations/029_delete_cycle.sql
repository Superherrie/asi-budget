-- 029: Admin "delete cycle" — removes a cycle and all of its cycle-scoped detail.
--
-- Used from Admin > Cycles to throw away a forecast or an unwanted draft budget.
-- Guard rails: admin only; refuses to delete the last remaining budget cycle.
-- Any cycle that was cloned FROM this one keeps its own data — we just clear the
-- base_cycle_id provenance pointer so the foreign key does not block the delete.

create or replace function budget_delete_cycle(p_cycle bigint)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not budget_is_admin() then
    raise exception 'Only an admin can delete a cycle.';
  end if;
  if not exists (select 1 from budget_cycles where id = p_cycle) then
    raise exception 'Cycle % does not exist.', p_cycle;
  end if;
  if (select kind from budget_cycles where id = p_cycle) = 'budget'
     and (select count(*) from budget_cycles where kind = 'budget') <= 1 then
    raise exception 'Cannot delete the only budget cycle.';
  end if;

  -- clear provenance pointers from any cycle cloned off this one
  update budget_cycles set base_cycle_id = null where base_cycle_id = p_cycle;

  -- cycle-scoped detail (budget_employees cascades to employee_lines, cellphones,
  -- team_members and that employee's training_lines)
  delete from budget_approvals              where cycle_id = p_cycle;
  delete from budget_cell_comments          where cycle_id = p_cycle;
  delete from budget_capex_lines            where cycle_id = p_cycle;
  delete from budget_ho_allocations         where cycle_id = p_cycle;
  delete from budget_lines                  where cycle_id = p_cycle;
  delete from budget_revenue_customer_lines where cycle_id = p_cycle;
  delete from budget_revenue_lines          where cycle_id = p_cycle;
  delete from budget_training_lines         where cycle_id = p_cycle;
  delete from budget_subcontractor_lines    where cycle_id = p_cycle;
  delete from budget_subcontractors         where cycle_id = p_cycle;
  delete from budget_vehicle_lines          where cycle_id = p_cycle;
  delete from budget_employees              where cycle_id = p_cycle;

  delete from budget_cycles where id = p_cycle;
end $$;

grant execute on function budget_delete_cycle(bigint) to authenticated;
