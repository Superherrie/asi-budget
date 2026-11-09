// Updates budget_actuals from scripts/seed-data.json (produced by a seed.mjs
// dry run) WITHOUT re-upserting account metadata — so detail-driven input_types
// (material_pct, training, ho_alloc, etc.) set by later migrations are preserved.
// Any genuinely new cost centre / account is inserted as-is; existing rows are
// left untouched except for their actuals.
//
// Rows the workbook no longer has are zeroed: when Finance moves an amount to
// another account (or another branch), the old account/branch row disappears
// from seed-data.json, and an upsert alone would leave its old figures in place.
// Only FY / cost-centre pairs the workbook covers are touched; other years stay.
//
//   node scripts/seed.mjs "<workbook.xlsx>"      # regenerate seed-data.json first
//   node scripts/update-actuals.mjs --dry-run    # show what would change, write nothing
//   node scripts/update-actuals.mjs
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dryRun = process.argv.includes('--dry-run')
const here = dirname(fileURLToPath(import.meta.url))
const envPath = join(here, '.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)\s*=\s*(.+)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
  }
}
const URL = process.env.SUPABASE_URL
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!URL || !KEY) { console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in scripts/.env'); process.exit(1) }

const data = JSON.parse(readFileSync(join(here, 'seed-data.json'), 'utf8'))
const { createClient } = await import('@supabase/supabase-js')
const sb = createClient(URL, KEY, { auth: { persistSession: false } })
const fail = (step, error) => { if (error) { console.error(`FAILED at ${step}:`, error.message ?? error); process.exit(1) } }
const MONTHS = Array.from({ length: 12 }, (_, i) => `m${i + 1}`)
if (dryRun) console.log('DRY RUN — nothing will be written.')

// existing maps
const ccMap = new Map(), accMap = new Map()
{
  const { data: ccs, error } = await sb.from('budget_cost_centres').select('id, code'); fail('read cost centres', error)
  for (const c of ccs) ccMap.set(String(c.code).toUpperCase(), c.id)
  const { data: accs, error: e2 } = await sb.from('budget_accounts').select('id, code'); fail('read accounts', e2)
  for (const a of accs) accMap.set(String(a.code), a.id)
}

// insert genuinely-new cost centres / accounts (do NOT touch existing input_types)
const newCcs = data.costCentres.filter((c) => !ccMap.has(String(c.code).toUpperCase()))
const newAccs = data.accounts.filter((a) => !accMap.has(String(a.code)))
if (newCcs.length) console.log(`${dryRun ? 'Would insert' : 'Inserting'} new cost centres:`, newCcs.map((c) => c.code).join(', '))
if (newAccs.length) console.log(`${dryRun ? 'Would insert' : 'Inserting'} new accounts:`, newAccs.map((a) => `${a.code} ${a.name}`).join(', '))
if (dryRun && (newCcs.length || newAccs.length)) {
  console.log('Dry run stops here: rows for the new cost centres / accounts cannot be matched until they exist.')
  process.exit(0)
}
if (newCcs.length) {
  const { error } = await sb.from('budget_cost_centres').insert(newCcs); fail('insert new cost centres', error)
}
if (newAccs.length) {
  const { error } = await sb.from('budget_accounts').insert(newAccs); fail('insert new accounts', error)
}
if (newCcs.length || newAccs.length) {
  const { data: ccs } = await sb.from('budget_cost_centres').select('id, code')
  for (const c of ccs) ccMap.set(String(c.code).toUpperCase(), c.id)
  const { data: accs } = await sb.from('budget_accounts').select('id, code')
  for (const a of accs) accMap.set(String(a.code), a.id)
}

// actuals from the workbook
const rows = data.actuals.map(({ cc, code, fyYear, months }) => ({
  fy_year: fyYear,
  cost_centre_id: ccMap.get(String(cc).toUpperCase()),
  account_id: accMap.get(String(code)),
  ...Object.fromEntries(months.map((v, i) => [MONTHS[i], Math.round(v * 100) / 100])),
}))
const missing = rows.filter((r) => !r.cost_centre_id || !r.account_id)
if (missing.length) { console.error(`ERROR: ${missing.length} actual rows have unknown cc/account — aborting.`); process.exit(1) }

// existing actuals for the same financial years (PostgREST caps a page at 1000)
const fys = [...new Set(rows.map((r) => r.fy_year))]
const existing = []
for (let from = 0; ; from += 1000) {
  const { data: page, error } = await sb.from('budget_actuals')
    .select(['id', 'fy_year', 'cost_centre_id', 'account_id', ...MONTHS].join(', '))
    .in('fy_year', fys).order('id').range(from, from + 999)
  fail('read existing actuals', error)
  existing.push(...page)
  if (page.length < 1000) break
}
const key = (r) => `${r.fy_year}|${r.cost_centre_id}|${r.account_id}`
const pairKey = (r) => `${r.fy_year}|${r.cost_centre_id}`
const incoming = new Set(rows.map(key))
const covered = new Set(rows.map(pairKey))
const existingByKey = new Map(existing.map((r) => [key(r), r]))
const changed = rows.filter((r) => {
  const old = existingByKey.get(key(r))
  return !old || MONTHS.some((m) => Math.abs(Number(old[m] ?? 0) - r[m]) >= 0.01)
})
const stale = existing.filter((r) => covered.has(pairKey(r)) && !incoming.has(key(r))
  && MONTHS.some((m) => Math.abs(Number(r[m] ?? 0)) >= 0.01))

const ccCode = new Map([...ccMap].map(([code, id]) => [id, code]))
const accCode = new Map([...accMap].map(([code, id]) => [id, code]))
console.log(`Workbook rows: ${rows.length} (${changed.length} new or changed) for FY ${fys.sort().join(', ')}`)
console.log(`Rows no longer in the workbook (to zero): ${stale.length}`)
for (const r of stale) {
  const total = MONTHS.reduce((s, m) => s + Number(r[m] ?? 0), 0)
  console.log(`  FY${r.fy_year} ${ccCode.get(r.cost_centre_id)} ${accCode.get(r.account_id)}  year total ${total.toFixed(2)}`)
}
if (dryRun) process.exit(0)

for (let i = 0; i < rows.length; i += 500) {
  const { error } = await sb.from('budget_actuals')
    .upsert(rows.slice(i, i + 500), { onConflict: 'fy_year,cost_centre_id,account_id' })
  fail(`actuals batch ${i}`, error)
  process.stdout.write(`  actuals ${Math.min(i + 500, rows.length)}/${rows.length}\r`)
}
if (stale.length) {
  const zeros = Object.fromEntries(MONTHS.map((m) => [m, 0]))
  const { error } = await sb.from('budget_actuals').update(zeros).in('id', stale.map((r) => r.id))
  fail('zero stale rows', error)
}
console.log(`\nDone. Upserted ${rows.length} actual rows, zeroed ${stale.length} (accounts/input_types untouched).`)
