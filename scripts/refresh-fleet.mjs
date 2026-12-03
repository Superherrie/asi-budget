// Rolling-forecast refresh — FLEET running costs + CELL PHONES.
//
// Replaces the remaining (forecast) months of a forecast cycle with the latest
// actual run-rate from the Fleet app's data (all in Supabase — no local file).
// Works at (cost centre, GL account) level, because the fleet journal only
// part-links costs to individual vehicles.
//
//   node scripts/refresh-fleet.mjs <forecastCycleId>                      # dry run
//   node scripts/refresh-fleet.mjs <forecastCycleId> --apply              # write
//   node scripts/refresh-fleet.mjs <forecastCycleId> --period 2026-10     # fleet month
//   node scripts/refresh-fleet.mjs <forecastCycleId> --cell-period 2026-11
//
// FLEET: from fleet_journal_lines (the GL-mapped monthly fleet journal). Latest
// month's net cost per branch per account for Fuel/Oil (215*), Maintenance
// (216*), Lease/Rental (218*) and Toll Fees (219*). Surveillance (217*) is NOT
// in the journal, so it is left as budgeted. Balance-sheet / control accounts
// (900*, 904*, 906*), card fees (404000) and fines (413000) are not touched.
// Fleet is posted PER (cost centre, account) as budget_lines, with the cloned
// vehicle detail zeroed for the forecast months, because the fleet journal only
// part-links costs to individual vehicles.
//
// CELL PHONES: PER EMPLOYEE, mirroring the budget (which models cell 100% per
// employee). The latest bill (fleet_cell_bill_lines) is bridged to each forecast
// employee via cell_no -> budget_cellphones.employee_id -> name+cost-centre, and
// that employee's cell-phone line gets the actual run-rate for the forecast
// months. Employees with no matched bill keep their budgeted cell. No cc-level
// cell is posted, so the per-employee cell grid stays the single source (no
// double count). Each matched employee's actual cell is also stored on
// budget_employees.actual_cell for the read-only reference column.
//
// Months 1..n (actuals_through) are left for the app to show as posted actuals.
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const envPath = join(here, '.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)\s*=\s*(.+)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
  }
}
const REF = 'pniqwvyscmxfxbhtsace'
const token = process.env.SUPABASE_ACCESS_TOKEN?.trim()
if (!token) { console.error('SUPABASE_ACCESS_TOKEN missing in scripts/.env'); process.exit(1) }
const Q = async (query) => {
  const res = await fetch(`https://api.supabase.com/v1/projects/${REF}/database/query`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  })
  const j = await res.json()
  if (!res.ok) throw new Error(JSON.stringify(j))
  return j
}

// ---- args ---------------------------------------------------------------
const args = process.argv.slice(2)
const cycleId = Number(args.find((a) => /^\d+$/.test(a)))
const apply = args.includes('--apply')
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
const fleetPeriodArg = arg('--period')
const cellPeriodArg = arg('--cell-period')
if (!cycleId) { console.error('Usage: node scripts/refresh-fleet.mjs <forecastCycleId> [--apply] [--period YYYY-MM] [--cell-period YYYY-MM]'); process.exit(1) }

// ---- cycle --------------------------------------------------------------
const [cyc] = await Q(`select id, name, fy_year, kind, status, actuals_through from budget_cycles where id=${cycleId}`)
if (!cyc) { console.error(`No cycle id ${cycleId}`); process.exit(1) }
if (cyc.kind !== 'forecast') { console.error(`Cycle ${cycleId} "${cyc.name}" is a ${cyc.kind}, not a forecast.`); process.exit(1) }
if (cyc.status !== 'open') { console.error(`Cycle ${cycleId} "${cyc.name}" is locked. Unlock it first.`); process.exit(1) }
const n = Number(cyc.actuals_through) || 0
if (n < 1 || n > 11) { console.error(`Cycle actuals_through=${cyc.actuals_through}; nothing to forecast.`); process.exit(1) }
const remMonths = Array.from({ length: 12 - n }, (_, i) => n + 1 + i)

// ---- periods ------------------------------------------------------------
const fleetPeriod = fleetPeriodArg || (await Q(`select max(period) p from fleet_journals where source='first_auto'`))[0].p
const cellPeriod = cellPeriodArg || (await Q(`select max(period) p from fleet_cell_bill_lines`))[0].p
if (!fleetPeriod) { console.error('No fleet journals found.'); process.exit(1) }

// ---- reference maps -----------------------------------------------------
const ccs = await Q('select id, upper(code) code from budget_cost_centres')
const ccMap = new Map(ccs.map((c) => [c.code, c.id]))
const accs = await Q('select id, code from budget_accounts')
const accMap = new Map(accs.map((a) => [String(a.code), a.id]))

// ---- FLEET run-rate: net cost per (branch, gl_account) for fuel/maint/lease/toll ----
const fleetRows = await Q(`
  select jl.branch_code, jl.gl_account, round(sum(jl.debit - jl.credit)::numeric, 2) amt
  from fleet_journal_lines jl join fleet_journals j on j.id = jl.journal_id
  where j.period = '${fleetPeriod}' and jl.gl_account ~ '^21[5689][0-9]{3}$'
  group by jl.branch_code, jl.gl_account
  having round(sum(jl.debit - jl.credit)::numeric, 2) <> 0
  order by jl.branch_code, jl.gl_account`)

// ---- CELL run-rate: PER EMPLOYEE via cell_no -> cellphone -> name+cc bridge ----
// Each forecast employee's latest actual cell cost + their cell-phone line id.
const MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const cellLabel = cellPeriod ? `${MON3[Number(cellPeriod.slice(5, 7)) - 1]} ${cellPeriod.slice(2, 4)}` : ''
let cellEmps = []
if (cellPeriod) {
  const cellSql = `
    with bill as (
      select cell_no, sum(total) amt from fleet_cell_bill_lines where period = '${cellPeriod}' group by cell_no),
    link as (
      select b.amt, lower(e1.name) nm, e1.cost_centre_id cc
      from bill b
      join budget_cellphones bc on bc.cell_no = b.cell_no and bc.employee_id is not null
      join budget_employees e1 on e1.id = bc.employee_id),
    peremp as (
      select ef.id emp_id, round(sum(link.amt)::numeric, 2) amt
      from link
      join budget_employees ef on ef.cycle_id = ${cycleId} and lower(ef.name) = link.nm and ef.cost_centre_id = link.cc
      group by ef.id)
    select p.emp_id, p.amt, e.name, e.cost_centre_id cc,
      (select el.id from budget_employee_lines el where el.employee_id = p.emp_id and el.kind = 'cellphone' order by el.id limit 1) line_id,
      (select count(*) from budget_employee_lines el where el.employee_id = p.emp_id and el.kind = 'cellphone') nlines
    from peremp p join budget_employees e on e.id = p.emp_id
    where p.amt <> 0`
  cellEmps = await Q(cellSql)
}

// ---- resolve to (cc, account) targets -----------------------------------
const targets = new Map() // key cc|acc -> { cc, acc, amt, label }
const unmapped = []       // strings
const addTarget = (ccId, accId, amt, label) => {
  const k = `${ccId}|${accId}`
  const t = targets.get(k) || { cc: ccId, acc: accId, amt: 0, label }
  t.amt += amt; targets.set(k, t)
}
let fleetTotal = 0
for (const r of fleetRows) {
  const cc = ccMap.get(String(r.branch_code || '').toUpperCase())
  const acc = accMap.get(String(r.gl_account))
  const amt = Number(r.amt)
  if (!cc) { unmapped.push(`fleet: branch "${r.branch_code}" ${r.gl_account} R${Math.round(amt)}`); continue }
  if (!acc) { unmapped.push(`fleet: account ${r.gl_account} not in budget`); continue }
  addTarget(cc, acc, amt, 'fleet'); fleetTotal += amt
}
// cell is per-employee (not a cc-level target)
const cellUpdates = cellEmps.filter((e) => e.line_id).map((e) => ({ line_id: Number(e.line_id), emp_id: Number(e.emp_id), amt: Number(e.amt) }))
const cellTotal = cellUpdates.reduce((s, e) => s + e.amt, 0)
const cellNoLine = cellEmps.filter((e) => !e.line_id)        // matched emp has no cellphone line to write to
const cellMultiLine = cellEmps.filter((e) => Number(e.nlines) > 1) // >1 cellphone line (only first is set)

// ---- report -------------------------------------------------------------
const f = (x) => 'R' + Math.round(x).toLocaleString('en-ZA')
const MONTH1 = ['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun']
const ccCode = new Map(ccs.map((c) => [c.id, c.code]))
console.log(`\nFleet + cell-phone forecast refresh — cycle ${cyc.id} "${cyc.name}" (FY${cyc.fy_year})`)
console.log(`Fleet month ${fleetPeriod}; cell-phone month ${cellPeriod}.`)
console.log(`Actuals through month ${n} (${MONTH1[n - 1]}); overwriting months ${remMonths.map((m) => MONTH1[m - 1]).join('–')} (${remMonths.length} months) with the latest monthly run-rate.`)
console.log(`\n  Fleet (fuel/maint/lease/toll): ${f(fleetTotal)}/mo  (× ${remMonths.length} = ${f(fleetTotal * remMonths.length)})`)
console.log(`    → ${targets.size} (cost centre × account) budget lines set.`)
console.log(`  Cell phones (per employee):    ${f(cellTotal)}/mo  (× ${remMonths.length} = ${f(cellTotal * remMonths.length)})`)
console.log(`    → ${cellUpdates.length} employees matched to the ${cellLabel} bill; unmatched staff keep their budgeted cell.`)
// per-cc fleet summary
const byCc = new Map()
for (const t of targets.values()) { const c = byCc.get(t.cc) || 0; byCc.set(t.cc, c + t.amt) }
console.log('\n  Fleet monthly run-rate per cost centre:')
for (const [cc, amt] of [...byCc].sort((a, b) => b[1] - a[1])) console.log(`    ${ccCode.get(cc).padEnd(5)} ${f(amt)}`)
if (unmapped.length) { console.log(`\n  ⚠ ${unmapped.length} unmapped fleet lines (left out):`); unmapped.forEach((u) => console.log('    ' + u)) }
if (cellNoLine.length) { console.log(`\n  ⚠ ${cellNoLine.length} matched staff have no cell-phone line to write (actual stored for reference only): ${cellNoLine.map((e) => e.name).join(', ')}`) }
if (cellMultiLine.length) { console.log(`\n  ⚠ ${cellMultiLine.length} staff have >1 cell-phone line (only the first is set): ${cellMultiLine.map((e) => e.name).join(', ')}`) }
console.log('\n  Surveillance (217*) and card fees/fines (404000/413000) are left as budgeted.')

if (!apply) { console.log('\nDry run only. Re-run with --apply to write.'); process.exit(0) }

// ---- apply --------------------------------------------------------------
// 1) FLEET: zero remaining months of cloned vehicle detail for fuel/maint/lease/toll
const zeroV = remMonths.map((m) => `m${m}=0`).join(',')
await Q(`update budget_vehicle_lines vl set ${zeroV}
  from budget_accounts a where a.id=vl.account_id and vl.cycle_id=${cycleId} and a.code ~ '^21[5689][0-9]{3}$';`)
// 2) FLEET: post run-rate as budget_lines per (cc, account): 0 for months 1..n, -amt for the rest
if (targets.size) {
  const months = (amt) => Array.from({ length: 12 }, (_, i) => (i + 1 <= n ? 0 : -amt)).join(',')
  const vals = [...targets.values()].map((t) => `(${cycleId},${t.cc},${t.acc},${months(t.amt)})`).join(',')
  const setRem = remMonths.map((m) => `m${m}=excluded.m${m}`).join(',')
  await Q(`
    insert into budget_lines (cycle_id,cost_centre_id,account_id,m1,m2,m3,m4,m5,m6,m7,m8,m9,m10,m11,m12)
    values ${vals}
    on conflict (cycle_id,cost_centre_id,account_id) do update set ${setRem};`)
}
console.log(`\nApplied fleet: zeroed cloned vehicle detail and posted ${targets.size} run-rate lines.`)
// 3) CELL: set each matched employee's cell-phone line remaining months to -actual
if (cellUpdates.length) {
  const setRem = remMonths.map((m) => `m${m} = v.amt`).join(', ')
  const vals = cellUpdates.map((e) => `(${e.line_id}, ${-e.amt})`).join(',')
  await Q(`update budget_employee_lines el set ${setRem}
           from (values ${vals}) as v(line_id, amt) where el.id = v.line_id;`)
  // store the reference actual on the employee (positive magnitude)
  const refVals = cellEmps.map((e) => `(${Number(e.emp_id)}, ${Number(e.amt)})`).join(',')
  await Q(`update budget_employees e set actual_cell = v.amt, actual_period = '${cellLabel}'
           from (values ${refVals}) as v(emp_id, amt) where e.id = v.emp_id;`)
  console.log(`Applied cell: set ${cellUpdates.length} employees' cell lines to the ${cellLabel} actual and stored the reference figure.`)
}
console.log('Done.')
