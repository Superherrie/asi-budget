// Rolling-forecast refresh — PAYROLL (salaries).
//
// Replaces the *remaining* (forecast) months of a forecast cycle's salary lines
// with the latest monthly CTC from the Payroll app master, so the forecast
// reflects the current run-rate instead of the cloned budget. Months 1..n
// (n = the cycle's actuals_through) are left alone — the app already shows those
// as posted actuals in the roll-ups. Only kind='salary' employee lines are
// touched; cell-phone lines, vehicles and everything else are left as budgeted.
//
//   node scripts/refresh-forecast.mjs <forecastCycleId>                 # dry run
//   node scripts/refresh-forecast.mjs <forecastCycleId> --apply         # write
//   node scripts/refresh-forecast.mjs <forecastCycleId> --period 2026-11
//   node scripts/refresh-forecast.mjs <forecastCycleId> --zero-leavers  # also zero staff no longer on payroll
//
// Matching mirrors the monthly payroll import: branch -> cost centre, category
// -> VIP salary account (ASI Connect ICS) or Consulting Fees (other companies),
// employee matched on cost-centre + "NAME SURNAME" (case-insensitive).
//
// Staff on payroll but not in the cycle are added as new (is_new) employees.
// Staff in the cycle but NOT on the latest payroll are LISTED but left as
// budgeted by default (they may be planned vacancies, e.g. "New Assistant") —
// pass --zero-leavers to zero their remaining months instead.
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
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  })
  const j = await res.json()
  if (!res.ok) throw new Error(JSON.stringify(j))
  return j
}

// ICS staff -> VIP salary accounts; other companies (e.g. Hlanganisa) -> Consulting Fees.
const CAT = { executive: '410000', sales: '212800', admin: '212500', operations: '212600', 'operations admin': '212700' }
const CONSULT = { executive: '407300', sales: '407100', admin: '407000', operations: '407200', 'operations admin': '407000' }
const isIcs = (c) => (c || '').trim().toLowerCase() === 'asi connect ics'
const normName = (first, last) => `${first || ''} ${last || ''}`.trim().replace(/\s+/g, ' ')

// ---- args ---------------------------------------------------------------
const args = process.argv.slice(2)
const cycleId = Number(args.find((a) => /^\d+$/.test(a)))
const apply = args.includes('--apply')
const zeroLeavers = args.includes('--zero-leavers')
const periodArg = (() => { const i = args.indexOf('--period'); return i >= 0 ? args[i + 1] : null })()
// Path to the Payroll app master JSON. Set PAYROLL_JSON in scripts/.env (that
// file is gitignored); or pass --payroll "<path>". Kept out of source because
// this repo is public.
const PAYROLL = (() => { const i = args.indexOf('--payroll'); return (i >= 0 ? args[i + 1] : process.env.PAYROLL_JSON?.trim()) || '' })()
if (!cycleId) {
  console.error('Usage: node scripts/refresh-forecast.mjs <forecastCycleId> [--apply] [--period YYYY-MM] [--zero-leavers]')
  process.exit(1)
}

// ---- cycle --------------------------------------------------------------
const [cyc] = await Q(`select id, name, fy_year, kind, status, actuals_through from budget_cycles where id=${cycleId}`)
if (!cyc) { console.error(`No cycle id ${cycleId}`); process.exit(1) }
if (cyc.kind !== 'forecast') { console.error(`Cycle ${cycleId} "${cyc.name}" is a ${cyc.kind}, not a forecast. Create a forecast first.`); process.exit(1) }
if (cyc.status !== 'open') { console.error(`Cycle ${cycleId} "${cyc.name}" is locked (${cyc.status}). Unlock it before refreshing.`); process.exit(1) }
const n = Number(cyc.actuals_through) || 0
if (n < 1 || n > 11) { console.error(`Cycle actuals_through=${cyc.actuals_through}; nothing sensible to forecast.`); process.exit(1) }
const remMonths = Array.from({ length: 12 - n }, (_, i) => n + 1 + i) // FY month numbers to overwrite

// ---- payroll latest period ---------------------------------------------
if (!PAYROLL) { console.error('Payroll master path not set. Add PAYROLL_JSON=<path> to scripts/.env, or pass --payroll "<path>".'); process.exit(1) }
if (!existsSync(PAYROLL)) { console.error(`Payroll master not found: ${PAYROLL}`); process.exit(1) }
const pay = JSON.parse(readFileSync(PAYROLL, 'utf8'))
const periods = [...new Set(pay.map((r) => r.period))].sort()
const period = periodArg || periods[periods.length - 1]
if (!periods.includes(period)) { console.error(`Period ${period} not in master. Available: ${periods.slice(-6).join(', ')}`); process.exit(1) }
const payRows = pay.filter((r) => r.period === period)
const MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const periodLabel = `${MON3[Number(period.slice(5, 7)) - 1]} ${period.slice(2, 4)}` // "Nov 26"

// ---- reference maps -----------------------------------------------------
const ccs = await Q('select id, upper(code) code from budget_cost_centres')
const ccMap = new Map(ccs.map((c) => [c.code, c.id]))
const accs = await Q('select id, code from budget_accounts')
const accMap = new Map(accs.map((a) => [String(a.code), a.id]))

// payroll -> intended line, keyed cc|lowername
const payByKey = new Map()
const paySkips = []
for (const r of payRows) {
  const cc = ccMap.get(String(r.branch || '').toUpperCase())
  const name = normName(r.name, r.surname)
  const catMap = isIcs(r.company) ? CAT : CONSULT
  const accCode = catMap[String(r.category || '').trim().toLowerCase()]
  const acc = accMap.get(accCode)
  const ctc = Math.abs(Number(r.ctc) || 0)
  if (!cc) { paySkips.push(`${name || r.emp_no}: unknown branch "${r.branch}"`); continue }
  if (!name) { paySkips.push(`emp ${r.emp_no}: no name`); continue }
  if (!acc) { paySkips.push(`${name}: unknown category "${r.category}" (${r.company})`); continue }
  const key = `${cc}|${name.toLowerCase()}`
  if (payByKey.has(key)) { payByKey.get(key).ctc += ctc; continue } // same person twice -> combine
  payByKey.set(key, { cc, name, ctc, acc, category: r.category, company: r.company })
}

// cycle's current salary lines, keyed cc|lowername
const lines = await Q(`
  select el.id line_id, el.account_id, e.id emp_id, e.name, e.cost_centre_id cc_id, upper(c.code) cc_code
  from budget_employee_lines el
  join budget_employees e on e.id = el.employee_id
  join budget_cost_centres c on c.id = e.cost_centre_id
  where e.cycle_id = ${cycleId} and el.kind = 'salary' and e.active`)
const lineByKey = new Map()
const dupLines = []
for (const l of lines) {
  const key = `${l.cc_id}|${l.name.toLowerCase()}`
  if (lineByKey.has(key)) { dupLines.push(l.name); continue }
  lineByKey.set(key, l)
}

// ---- classify -----------------------------------------------------------
const updates = []  // { line_id, ctc }
const joiners = []  // { cc, name, acc, ctc }
for (const [key, p] of payByKey) {
  const l = lineByKey.get(key)
  if (l) updates.push({ line_id: l.line_id, ctc: p.ctc, name: p.name, cc_code: p.cc, oldAcc: l.account_id, newAccCode: p.acc })
  else joiners.push(p)
}
const leavers = []
for (const [key, l] of lineByKey) if (!payByKey.has(key)) leavers.push(l)

// ---- report -------------------------------------------------------------
const f = (x) => 'R' + Math.round(x).toLocaleString('en-ZA')
const MONTH1 = ['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun']
console.log(`\nForecast refresh — cycle ${cyc.id} "${cyc.name}" (FY${cyc.fy_year})`)
console.log(`Payroll period ${period}, ${payRows.length} staff rows.`)
console.log(`Actuals through month ${n} (${MONTH1[n - 1]}); forecasting months ${remMonths.map((m) => MONTH1[m - 1]).join('–')} (${remMonths.length} months) at the latest monthly CTC.`)
const updMonthly = updates.reduce((s, u) => s + u.ctc, 0)
const joinMonthly = joiners.reduce((s, j) => s + j.ctc, 0)
console.log(`\n  ${updates.length} matched staff   — monthly CTC ${f(updMonthly)}  (× ${remMonths.length} mo = ${f(updMonthly * remMonths.length)})`)
console.log(`  ${joiners.length} new on payroll  — monthly CTC ${f(joinMonthly)}  (added as new employees)`)
console.log(`  ${leavers.length} in cycle, not on payroll — ${zeroLeavers ? 'remaining months ZEROED' : 'LEFT as budgeted (use --zero-leavers to zero)'}`)
if (paySkips.length) { console.log(`\n  ${paySkips.length} payroll rows skipped:`); paySkips.forEach((s) => console.log('    ' + s)) }
if (dupLines.length) console.log(`\n  ⚠ duplicate names in cycle (first used): ${dupLines.join(', ')}`)
if (joiners.length) { console.log(`\n  New employees to add:`); joiners.forEach((j) => console.log(`    ${j.cc}  ${j.name}  ${f(j.ctc)}/mo`)) }
if (leavers.length) { console.log(`\n  In cycle, not on ${period} payroll:`); leavers.forEach((l) => console.log(`    ${l.cc_code}  ${l.name}`)) }
const accChanges = updates.filter((u) => u.newAccCode !== u.oldAcc)
if (accChanges.length) console.log(`\n  ℹ ${accChanges.length} matched staff are in a different salary account on payroll (left unchanged to preserve VIP / NON-VIP split): ${accChanges.map((u) => u.name).join(', ')}`)

if (!apply) { console.log('\nDry run only. Re-run with --apply to write.'); process.exit(0) }

// ---- apply --------------------------------------------------------------
const esc = (s) => String(s).replace(/'/g, "''")
// 1) matched: overwrite remaining months with -ctc
if (updates.length) {
  const setRem = remMonths.map((m) => `m${m} = v.amt`).join(', ')
  const vals = updates.map((u) => `(${u.line_id}, ${-u.ctc})`).join(',')
  await Q(`update budget_employee_lines el set ${setRem}
           from (values ${vals}) as v(line_id, amt) where el.id = v.line_id;`)
  console.log(`\nUpdated ${updates.length} salary lines.`)
}
// 2) joiners: insert employee + salary line (0 for actual months, -ctc for the rest)
if (joiners.length) {
  const data = joiners.map((j) => `(${j.cc}, '${esc(j.name)}', ${j.acc}, ${j.ctc})`).join(',')
  const monthsSel = Array.from({ length: 12 }, (_, i) => (i + 1 <= n ? '0' : '-d.ctc')).join(',')
  await Q(`
    with data(cost_centre_id, name, acc, ctc) as (values ${data}),
    ins as (
      insert into budget_employees (cycle_id, cost_centre_id, name, title, is_new, active)
      select ${cycleId}, d.cost_centre_id, d.name, '', true, true from data d
      where not exists (select 1 from budget_employees e
        where e.cycle_id=${cycleId} and e.cost_centre_id=d.cost_centre_id and lower(e.name)=lower(d.name))
      returning id, cost_centre_id, name)
    insert into budget_employee_lines (employee_id, kind, account_id, m1,m2,m3,m4,m5,m6,m7,m8,m9,m10,m11,m12)
    select ins.id, 'salary', d.acc, ${monthsSel}
    from ins join data d on d.cost_centre_id=ins.cost_centre_id and lower(d.name)=lower(ins.name);`)
  console.log(`Added ${joiners.length} new employees with salary lines.`)
}
// 3) leavers: optionally zero remaining months
if (zeroLeavers && leavers.length) {
  const setRem = remMonths.map((m) => `m${m} = 0`).join(', ')
  const ids = leavers.map((l) => l.line_id).join(',')
  await Q(`update budget_employee_lines set ${setRem} where id in (${ids});`)
  console.log(`Zeroed remaining months for ${leavers.length} leavers.`)
}
// 4) reference: store the latest actual monthly CTC per employee (shown read-only on the Salaries tab)
{
  const vals = [...payByKey.values()].map((p) => `(${p.cc}, '${esc(p.name.toLowerCase())}', ${p.ctc})`).join(',')
  await Q(`update budget_employees e set actual_salary = v.ctc, actual_period = '${periodLabel}'
           from (values ${vals}) as v(cc, nm, ctc)
           where e.cycle_id = ${cycleId} and e.cost_centre_id = v.cc and lower(e.name) = v.nm;`)
  console.log(`Stored previous-month actual salary (${periodLabel}) for the matched staff.`)
}
console.log('\nDone.')
