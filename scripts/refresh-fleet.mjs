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
// CELL PHONES: from fleet_cell_bill_lines x fleet_cell_contracts — latest
// month's total per branch per staff category -> cell-phone accounts 210*.
//
// For each targeted account the cloned per-detail (vehicle lines / cell-phone
// employee lines) is ZEROED for the remaining months and the run-rate is posted
// as a single budget_lines row per (cost centre, account), so the forecast's
// remaining months equal the latest actual month. Months 1..n (actuals_through)
// are left for the app to show as posted actuals in the roll-ups.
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

const CELL_ACC = { Admin: '210000', 'Ops Cabling': '210100', 'Ops Admin': '210200', Sales: '210300', Exec: '210400' }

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

// ---- CELL run-rate: total per (branch, category) -> cell accounts ----
const cellRows = await Q(`
  select c.branch_code, c.category, round(sum(b.total)::numeric, 2) amt
  from fleet_cell_bill_lines b join fleet_cell_contracts c on c.id = b.contract_id
  where b.period = '${cellPeriod}'
  group by c.branch_code, c.category
  having round(sum(b.total)::numeric, 2) <> 0
  order by c.branch_code, c.category`)

// ---- resolve to (cc, account) targets -----------------------------------
const targets = new Map() // key cc|acc -> { cc, acc, amt, label }
const unmapped = []       // strings
const addTarget = (ccId, accId, amt, label) => {
  const k = `${ccId}|${accId}`
  const t = targets.get(k) || { cc: ccId, acc: accId, amt: 0, label }
  t.amt += amt; targets.set(k, t)
}
let fleetTotal = 0, cellTotal = 0
for (const r of fleetRows) {
  const cc = ccMap.get(String(r.branch_code || '').toUpperCase())
  const acc = accMap.get(String(r.gl_account))
  const amt = Number(r.amt)
  if (!cc) { unmapped.push(`fleet: branch "${r.branch_code}" ${r.gl_account} R${Math.round(amt)}`); continue }
  if (!acc) { unmapped.push(`fleet: account ${r.gl_account} not in budget`); continue }
  addTarget(cc, acc, amt, 'fleet'); fleetTotal += amt
}
for (const r of cellRows) {
  const cc = ccMap.get(String(r.branch_code || '').toUpperCase())
  const accCode = CELL_ACC[String(r.category || '').trim()]
  const acc = accMap.get(accCode)
  const amt = Number(r.amt)
  if (!cc || !accCode || !acc) { unmapped.push(`cell: branch "${r.branch_code}" cat "${r.category}" R${Math.round(amt)}`); continue }
  addTarget(cc, acc, amt, 'cell'); cellTotal += amt
}

// ---- report -------------------------------------------------------------
const f = (x) => 'R' + Math.round(x).toLocaleString('en-ZA')
const MONTH1 = ['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun']
const ccCode = new Map(ccs.map((c) => [c.id, c.code]))
const accCode = new Map(accs.map((a) => [a.id, a.code]))
console.log(`\nFleet + cell-phone forecast refresh — cycle ${cyc.id} "${cyc.name}" (FY${cyc.fy_year})`)
console.log(`Fleet month ${fleetPeriod}; cell-phone month ${cellPeriod}.`)
console.log(`Actuals through month ${n} (${MONTH1[n - 1]}); overwriting months ${remMonths.map((m) => MONTH1[m - 1]).join('–')} (${remMonths.length} months) with the latest monthly run-rate.`)
console.log(`\n  Fleet (fuel/maint/lease/toll): ${f(fleetTotal)}/mo  (× ${remMonths.length} = ${f(fleetTotal * remMonths.length)})`)
console.log(`  Cell phones:                   ${f(cellTotal)}/mo  (× ${remMonths.length} = ${f(cellTotal * remMonths.length)})`)
console.log(`  ${targets.size} (cost centre × account) lines will be set.`)
// per-cc fleet summary
const byCc = new Map()
for (const t of targets.values()) { const c = byCc.get(t.cc) || 0; byCc.set(t.cc, c + t.amt) }
console.log('\n  Monthly run-rate per cost centre:')
for (const [cc, amt] of [...byCc].sort((a, b) => b[1] - a[1])) console.log(`    ${ccCode.get(cc).padEnd(5)} ${f(amt)}`)
if (unmapped.length) { console.log(`\n  ⚠ ${unmapped.length} unmapped lines (left out):`); unmapped.forEach((u) => console.log('    ' + u)) }
console.log('\n  Surveillance (217*) and card fees/fines (404000/413000) are left as budgeted.')

if (!apply) { console.log('\nDry run only. Re-run with --apply to write.'); process.exit(0) }

// ---- apply --------------------------------------------------------------
// 1) zero remaining months of cloned vehicle detail for fuel/maint/lease/toll
const zeroV = remMonths.map((m) => `m${m}=0`).join(',')
await Q(`update budget_vehicle_lines vl set ${zeroV}
  from budget_accounts a where a.id=vl.account_id and vl.cycle_id=${cycleId} and a.code ~ '^21[5689][0-9]{3}$';`)
// 2) zero remaining months of cloned cell-phone employee detail (210*)
await Q(`update budget_employee_lines el set ${zeroV}
  from budget_employees e, budget_accounts a
  where e.id=el.employee_id and a.id=el.account_id and e.cycle_id=${cycleId}
    and el.kind='cellphone' and a.code ~ '^210[0-9]{3}$';`)
// 3) post run-rate as budget_lines per (cc, account): 0 for months 1..n, -amt for the rest
const months = (amt) => Array.from({ length: 12 }, (_, i) => (i + 1 <= n ? 0 : -amt)).join(',')
const vals = [...targets.values()].map((t) => `(${cycleId},${t.cc},${t.acc},${months(t.amt)})`).join(',')
const setRem = remMonths.map((m) => `m${m}=excluded.m${m}`).join(',')
await Q(`
  insert into budget_lines (cycle_id,cost_centre_id,account_id,m1,m2,m3,m4,m5,m6,m7,m8,m9,m10,m11,m12)
  values ${vals}
  on conflict (cycle_id,cost_centre_id,account_id) do update set ${setRem};`)
console.log(`\nApplied: zeroed cloned fleet/cell detail for the forecast months and posted ${targets.size} run-rate lines.`)
console.log('Done.')
