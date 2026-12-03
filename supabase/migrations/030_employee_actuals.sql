-- 030: Per-employee "previous month actual" reference figures, captured by the
-- forecast refresh scripts and shown read-only on the Salaries & Cell Phones
-- tab so you can forecast each person's remaining months against what they
-- actually cost last month.
--
--   actual_salary  latest actual monthly CTC   (from the Payroll master; refresh-forecast.mjs)
--   actual_cell    latest actual monthly cell bill, excl VAT (from fleet_cell_bill_lines; refresh-fleet.mjs)
--   actual_period  human label of the month these came from, e.g. "Nov 26"
-- All nullable; only forecast cycles get them populated. Positive magnitudes.

alter table budget_employees
  add column if not exists actual_salary numeric,
  add column if not exists actual_cell   numeric,
  add column if not exists actual_period  text;
