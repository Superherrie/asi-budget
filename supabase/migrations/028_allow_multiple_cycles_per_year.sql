-- 028: Allow more than one cycle to share a financial year.
--
-- A rolling forecast is a cycle with the SAME fy_year as the budget it is based
-- on (e.g. "FY2027" budget + "FY2027 Forecast Oct"). The original
-- UNIQUE (fy_year) constraint from 001_init made that impossible — creating any
-- forecast failed with a duplicate-key error. Drop it. Cycle names are still
-- unique (budget_cycles_name_key), which is what actually prevents duplicates.

alter table budget_cycles drop constraint if exists budget_cycles_fy_year_key;
