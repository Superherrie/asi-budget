-- 027: multi-cycle support — create/clone cycles, forecast metadata, lock/unlock.
--
-- Adds forecast metadata to budget_cycles and three admin RPCs:
--   budget_clone_cycle(from,to,uplift)  — copies all cycle-scoped detail
--   budget_create_cycle(...)            — inserts a cycle and optionally clones a base
--   budget_set_cycle_status(cycle,status) — lock ('closed') / unlock ('open')
--
-- Global data (cost centres, accounts, customers, teams, vehicles) is shared across
-- cycles and is NOT copied. Employees and subcontractors are cycle-scoped entities,
-- so they are re-created and their ids remapped for the dependent line tables.

alter table budget_cycles
  add column if not exists kind text not null default 'budget'
    check (kind in ('budget', 'forecast')),
  add column if not exists base_cycle_id bigint references budget_cycles (id),
  add column if not exists actuals_through smallint
    check (actuals_through is null or actuals_through between 0 and 12),
  add column if not exists created_at timestamptz not null default now();

-- ---------------------------------------------------------------------------
-- Clone every cycle-scoped row from p_from into p_to, multiplying money
-- columns by (1 + p_uplift/100). Does NOT copy approvals or cell comments.
-- ---------------------------------------------------------------------------
create or replace function budget_clone_cycle(p_from bigint, p_to bigint, p_uplift numeric default 0)
returns void language plpgsql security definer set search_path = public as
$$
declare
  f numeric := 1 + coalesce(p_uplift, 0) / 100.0;
  r record;
  new_id bigint;
begin
  if not budget_is_admin() then
    raise exception 'Only an administrator may clone a cycle';
  end if;

  create temp table _emp_map (old_id bigint primary key, new_id bigint) on commit drop;
  create temp table _sub_map (old_id bigint primary key, new_id bigint) on commit drop;

  -- Employees (cycle-scoped entity) + id map
  for r in select * from budget_employees where cycle_id = p_from loop
    insert into budget_employees (cycle_id, cost_centre_id, name, title, is_new, active)
    values (p_to, r.cost_centre_id, r.name, r.title, r.is_new, r.active)
    returning id into new_id;
    insert into _emp_map (old_id, new_id) values (r.id, new_id);
  end loop;

  -- Employee lines (salary / cellphone), money uplifted
  insert into budget_employee_lines (employee_id, kind, account_id, m1,m2,m3,m4,m5,m6,m7,m8,m9,m10,m11,m12)
  select em.new_id, el.kind, el.account_id,
         el.m1*f, el.m2*f, el.m3*f, el.m4*f, el.m5*f, el.m6*f, el.m7*f, el.m8*f, el.m9*f, el.m10*f, el.m11*f, el.m12*f
  from budget_employee_lines el join _emp_map em on em.old_id = el.employee_id;

  -- Team memberships for the cloned employees (teams are global)
  insert into budget_team_members (team_id, employee_id, is_leader)
  select tm.team_id, em.new_id, tm.is_leader
  from budget_team_members tm join _emp_map em on em.old_id = tm.employee_id;

  -- Subcontractors (cycle-scoped entity) + id map
  for r in select * from budget_subcontractors where cycle_id = p_from loop
    insert into budget_subcontractors (cycle_id, cost_centre_id, name, kind, active)
    values (p_to, r.cost_centre_id, r.name, r.kind, r.active)
    returning id into new_id;
    insert into _sub_map (old_id, new_id) values (r.id, new_id);
  end loop;

  insert into budget_subcontractor_lines (cycle_id, cost_centre_id, subcontractor_id, m1,m2,m3,m4,m5,m6,m7,m8,m9,m10,m11,m12)
  select p_to, sl.cost_centre_id, sm.new_id,
         sl.m1*f, sl.m2*f, sl.m3*f, sl.m4*f, sl.m5*f, sl.m6*f, sl.m7*f, sl.m8*f, sl.m9*f, sl.m10*f, sl.m11*f, sl.m12*f
  from budget_subcontractor_lines sl join _sub_map sm on sm.old_id = sl.subcontractor_id;

  -- Revenue lines (team_id / customer_id are global; subcontractor_id remapped). pct unchanged.
  insert into budget_revenue_lines (cycle_id, cost_centre_id, team_id, customer_id, account_id, subcontractor_id, material_pct,
                                     m1,m2,m3,m4,m5,m6,m7,m8,m9,m10,m11,m12)
  select p_to, rl.cost_centre_id, rl.team_id, rl.customer_id, rl.account_id, sm.new_id, rl.material_pct,
         rl.m1*f, rl.m2*f, rl.m3*f, rl.m4*f, rl.m5*f, rl.m6*f, rl.m7*f, rl.m8*f, rl.m9*f, rl.m10*f, rl.m11*f, rl.m12*f
  from budget_revenue_lines rl left join _sub_map sm on sm.old_id = rl.subcontractor_id;

  insert into budget_revenue_customer_lines (cycle_id, cost_centre_id, customer_id, m1,m2,m3,m4,m5,m6,m7,m8,m9,m10,m11,m12)
  select p_to, cost_centre_id, customer_id,
         m1*f,m2*f,m3*f,m4*f,m5*f,m6*f,m7*f,m8*f,m9*f,m10*f,m11*f,m12*f
  from budget_revenue_customer_lines where cycle_id = p_from;

  -- Direct budget lines
  insert into budget_lines (cycle_id, cost_centre_id, account_id, m1,m2,m3,m4,m5,m6,m7,m8,m9,m10,m11,m12)
  select p_to, cost_centre_id, account_id,
         m1*f,m2*f,m3*f,m4*f,m5*f,m6*f,m7*f,m8*f,m9*f,m10*f,m11*f,m12*f
  from budget_lines where cycle_id = p_from;

  -- Vehicle lines (vehicles are global)
  insert into budget_vehicle_lines (cycle_id, vehicle_id, account_id, m1,m2,m3,m4,m5,m6,m7,m8,m9,m10,m11,m12)
  select p_to, vehicle_id, account_id,
         m1*f,m2*f,m3*f,m4*f,m5*f,m6*f,m7*f,m8*f,m9*f,m10*f,m11*f,m12*f
  from budget_vehicle_lines where cycle_id = p_from;

  -- Training (employee_id remapped where set)
  insert into budget_training_lines (cycle_id, cost_centre_id, employee_id, kind, provider, month, amount)
  select p_to, t.cost_centre_id, em.new_id, t.kind, t.provider, t.month, t.amount*f
  from budget_training_lines t left join _emp_map em on em.old_id = t.employee_id
  where t.cycle_id = p_from;

  -- Capex
  insert into budget_capex_lines (cycle_id, cost_centre_id, description, capex_date, amount, supplier, category)
  select p_to, cost_centre_id, description, capex_date, amount*f, supplier, category
  from budget_capex_lines where cycle_id = p_from;

  -- HO allocations
  insert into budget_ho_allocations (cycle_id, cost_centre_id, m1,m2,m3,m4,m5,m6,m7,m8,m9,m10,m11,m12)
  select p_to, cost_centre_id,
         m1*f,m2*f,m3*f,m4*f,m5*f,m6*f,m7*f,m8*f,m9*f,m10*f,m11*f,m12*f
  from budget_ho_allocations where cycle_id = p_from;
end;
$$;

-- ---------------------------------------------------------------------------
-- Create a cycle (optionally cloned from a base). Returns the new cycle id.
-- ---------------------------------------------------------------------------
create or replace function budget_create_cycle(
  p_name text,
  p_fy_year int,
  p_kind text default 'budget',
  p_clone_from bigint default null,
  p_uplift numeric default 0,
  p_actuals_through smallint default null
) returns bigint language plpgsql security definer set search_path = public as
$$
declare new_cycle bigint;
begin
  if not budget_is_admin() then
    raise exception 'Only an administrator may create a cycle';
  end if;
  if p_kind not in ('budget', 'forecast') then
    raise exception 'kind must be budget or forecast';
  end if;

  insert into budget_cycles (name, fy_year, status, kind, base_cycle_id, actuals_through)
  values (p_name, p_fy_year, 'open', p_kind, p_clone_from, p_actuals_through)
  returning id into new_cycle;

  if p_clone_from is not null then
    perform budget_clone_cycle(p_clone_from, new_cycle, p_uplift);
  end if;

  return new_cycle;
end;
$$;

-- ---------------------------------------------------------------------------
-- Lock ('closed') / unlock ('open') a cycle from the app (admin only).
-- ---------------------------------------------------------------------------
create or replace function budget_set_cycle_status(p_cycle bigint, p_status text)
returns void language plpgsql security definer set search_path = public as
$$
begin
  if not budget_is_admin() then
    raise exception 'Only an administrator may lock or unlock a cycle';
  end if;
  if p_status not in ('open', 'closed') then
    raise exception 'status must be open or closed';
  end if;
  update budget_cycles set status = p_status where id = p_cycle;
end;
$$;

grant execute on function budget_clone_cycle(bigint, bigint, numeric) to authenticated;
grant execute on function budget_create_cycle(text, int, text, bigint, numeric, smallint) to authenticated;
grant execute on function budget_set_cycle_status(bigint, text) to authenticated;
