import { Fragment, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import MonthGrid, { type GridRow } from '../components/MonthGrid'
import StatusBadge from '../components/StatusBadge'
import { computeStatement } from '../lib/statement'
import { monthLabels } from '../lib/months'
import { fmt, fmtPct } from '../lib/format'
import { supabase } from '../lib/supabase'
import { monthsOf } from '../hooks/useBudget'
import { useAuth } from '../context/AuthContext'
import { useCycle } from '../context/CycleContext'
import { blendForecast, forecastThrough } from '../lib/forecast'
import type { Account, Approval, ApprovalStatus } from '../lib/types'

type CcValues = Map<number, Map<number, number[]>> // cc -> account -> months
type Row = Record<string, unknown>

// Business verticals, per the ICS monthly-reporting structure. Cost centres not
// listed fall into a trailing "Other" group so the grand total always ties.
const VERTICALS: { label: string; codes: string[] }[] = [
  { label: 'National', codes: ['CAP', 'CPT', 'DBN', 'ESL', 'GAU', 'MDB', 'VEN'] },
  { label: 'Industrial', codes: ['KAT', 'RST', 'SEC', 'RCH', 'VER', 'MED'] },
  { label: 'Data Centres', codes: ['DCS'] },
  { label: 'Head Office', codes: ['000', 'ZZZ'] },
]

// PostgREST caps a single response at 1000 rows; page through so company-wide
// tables (budget_actuals, the statement view) are summed in full.
async function fetchAllRows(
  page: (from: number, to: number) => PromiseLike<{ data: Row[] | null }>,
): Promise<Row[]> {
  const SIZE = 1000
  const all: Row[] = []
  for (let from = 0; ; from += SIZE) {
    const { data } = await page(from, from + SIZE - 1)
    const rows = data ?? []
    all.push(...rows)
    if (rows.length < SIZE) break
  }
  return all
}

function totalsFor(accounts: Account[], values: Map<number, number[]>) {
  const single = new Map<number, number[]>()
  for (const [id, months] of values) single.set(id, [months.reduce((s, v) => s + v, 0), ...Array(11).fill(0)])
  const out = new Map<string, number>()
  for (const line of computeStatement(accounts, single)) out.set(line.key, line.months[0])
  return out
}

export default function CompanyView() {
  const { costCentres } = useAuth()
  const { cycle } = useCycle()
  const [accounts, setAccounts] = useState<Account[]>([])
  const [budgetByCc, setBudgetByCc] = useState<CcValues>(new Map())
  const [actualByCc, setActualByCc] = useState<CcValues>(new Map())
  const [actualsByFy, setActualsByFy] = useState<Map<number, Map<number, number[]>>>(new Map())
  const [approvals, setApprovals] = useState<Approval[]>([])
  const [filter, setFilter] = useState<'all' | 'submitted' | 'approved'>('all')
  const [loaded, setLoaded] = useState(false)
  // Training/demo cost centres are excluded from every company roll-up.
  const [excludedIds, setExcludedIds] = useState<Set<number>>(new Set())

  useEffect(() => {
    const cyc = cycle
    if (!cyc) { setLoaded(true); return }
    setLoaded(false)
    let cancelled = false
    void (async () => {
      const [accRes, apprRes, demoRes, viewRows, actRows] = await Promise.all([
        supabase.from('budget_accounts').select('*').order('sort_order'),
        supabase.from('budget_approvals').select('*').eq('cycle_id', cyc.id),
        supabase.from('budget_cost_centres').select('id').eq('code', 'DEMO'),
        // both of these can exceed PostgREST's 1000-row cap, so page through them
        fetchAllRows((from, to) => supabase.from('budget_statement_lines').select('*').eq('cycle_id', cyc.id).range(from, to)),
        fetchAllRows((from, to) => supabase.from('budget_actuals').select('*').range(from, to)),
      ])
      if (cancelled) return
      const excluded = new Set<number>(((demoRes.data ?? []) as { id: number }[]).map((r) => r.id))
      setExcludedIds(excluded)
      setAccounts((accRes.data as Account[]) ?? [])
      const byCc: CcValues = new Map()
      for (const r of viewRows) {
        const cc = r.cost_centre_id as number
        if (excluded.has(cc)) continue
        if (!byCc.has(cc)) byCc.set(cc, new Map())
        byCc.get(cc)!.set(r.account_id as number, monthsOf(r))
      }
      setBudgetByCc(byCc)
      // company-wide actuals summed per FY per account (demo excluded)
      const act = new Map<number, Map<number, number[]>>()
      // per-cost-centre actuals for THIS cycle's FY — needed to blend a forecast
      const perCc = new Map<number, Map<number, number[]>>()
      for (const r of actRows) {
        const ccId = r.cost_centre_id as number
        if (excluded.has(ccId)) continue
        const fy = r.fy_year as number
        const accId = r.account_id as number
        const months = monthsOf(r)
        if (!act.has(fy)) act.set(fy, new Map())
        const m = act.get(fy)!
        const cur = m.get(accId)
        m.set(accId, cur ? cur.map((v, i) => v + months[i]) : months)
        if (fy === cyc.fy_year) {
          let cm = perCc.get(ccId); if (!cm) { cm = new Map(); perCc.set(ccId, cm) }
          cm.set(accId, months)
        }
      }
      if (cancelled) return
      setActualsByFy(act)
      setActualByCc(perCc)
      setApprovals((apprRes.data as Approval[]) ?? [])
      setLoaded(true)
    })()
    return () => { cancelled = true }
  }, [cycle])

  const statusOf = (ccId: number): ApprovalStatus =>
    approvals.find((a) => a.cost_centre_id === ccId)?.status ?? 'draft'

  const includedCcs = useMemo(
    () =>
      costCentres.filter((cc) => {
        if (excludedIds.has(cc.id)) return false
        if (filter === 'all') return true
        const s = statusOf(cc.id)
        return filter === 'approved' ? s === 'approved' : s === 'submitted' || s === 'approved'
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [costCentres, filter, approvals, excludedIds],
  )

  // For a forecast cycle, show each branch as actuals (elapsed months) + forecast.
  const fcN = forecastThrough(cycle)
  const displayByCc = useMemo(() => {
    if (fcN <= 0) return budgetByCc
    const out: CcValues = new Map()
    const ccIds = new Set<number>([...budgetByCc.keys(), ...actualByCc.keys()])
    for (const ccId of ccIds) {
      out.set(ccId, blendForecast(fcN, budgetByCc.get(ccId) ?? new Map(), actualByCc.get(ccId)))
    }
    return out
  }, [fcN, budgetByCc, actualByCc])

  const companyValues = useMemo(() => {
    const sum = new Map<number, number[]>()
    for (const cc of includedCcs) {
      for (const [accId, months] of displayByCc.get(cc.id) ?? []) {
        const cur = sum.get(accId)
        sum.set(accId, cur ? cur.map((v, i) => v + months[i]) : [...months])
      }
    }
    return sum
  }, [includedCcs, displayByCc])

  const stmt = useMemo(() => computeStatement(accounts, companyValues), [accounts, companyValues])
  const ctx25 = useMemo(() => totalsFor(accounts, actualsByFy.get(2025) ?? new Map()), [accounts, actualsByFy])
  const ctx26 = useMemo(() => totalsFor(accounts, actualsByFy.get(2026) ?? new Map()), [accounts, actualsByFy])

  const perCcTotals = useMemo(
    () => new Map(includedCcs.map((cc) => [cc.id, totalsFor(accounts, displayByCc.get(cc.id) ?? new Map())])),
    [includedCcs, accounts, displayByCc],
  )

  if (!loaded) return <div className="text-slate-500">Loading company view…</div>
  if (!cycle) return <div className="text-slate-500">No budget cycle selected.</div>

  const rows: GridRow[] = stmt.map((line) => ({
    key: line.key,
    label: line.label,
    display: line.months,
    kind: line.kind === 'account' ? 'input' : line.kind,
    readOnly: true,
    indent: line.indent,
    context: [ctx25.get(line.key) ?? null, ctx26.get(line.key) ?? null],
  }))

  // Each column renders from a key-getter `g` (per cost centre) or `s` (Σ over a
  // list). Using the same function for both makes subtotals/totals correct:
  // money = Σ of a (possibly computed) line; pct = (computed num) / (computed den),
  // weighted on totals. HO charge = EBITDA after HO − EBITDA (what the branch pays HO).
  type G = (k: string) => number
  type Col = { label: string; render: (g: G) => string }
  const money = (label: string, f: (g: G) => number): Col => ({ label, render: (g) => fmt(f(g)) })
  const pctOf = (label: string, num: (g: G) => number, den: (g: G) => number): Col =>
    ({ label, render: (g) => { const d = den(g); return fmtPct(d ? num(g) / d : 0) } })
  const hoCharge = (g: G) => g('t_ebitda_ho') - g('t_ebitda')
  const columns: Col[] = [
    money('Sales', (g) => g('t_sales')),
    money('Gross Profit', (g) => g('t_gp')),
    pctOf('GP %', (g) => g('t_gp'), (g) => g('t_sales')),
    money('EBITDA', (g) => g('t_ebitda')),
    money('HO charge', hoCharge),
    pctOf('HO charge %', hoCharge, (g) => g('t_sales')),
    money('EBITDA after HO', (g) => g('t_ebitda_ho')),
    pctOf('EBITDA after HO %', (g) => g('t_ebitda_ho'), (g) => g('t_sales')),
    money('PBT', (g) => g('t_pbt')),
  ]
  // getter for one cost centre's totals, and for a Σ over a list of cost centres
  const getFor = (t: Map<string, number> | undefined): G => (k) => t?.get(k) ?? 0
  const sumOver = (ccList: typeof includedCcs): G => (k) =>
    ccList.reduce((s, cc) => s + (perCcTotals.get(cc.id)?.get(k) ?? 0), 0)

  // group the included cost centres into the business verticals
  const groups = VERTICALS
    .map((v) => ({ label: v.label, ccs: includedCcs.filter((cc) => v.codes.includes(cc.code)) }))
    .filter((g) => g.ccs.length)
  const placed = new Set(groups.flatMap((g) => g.ccs.map((cc) => cc.id)))
  const other = includedCcs.filter((cc) => !placed.has(cc.id))
  if (other.length) groups.push({ label: 'Other', ccs: other })
  const nCols = 2 + columns.length

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold text-sky-950">Company View — {cycle.name}</h1>
        {fcN > 0 && (
          <span className="rounded-md bg-amber-100 px-2 py-1 text-xs font-medium text-amber-800">
            Forecast — first {fcN} month{fcN > 1 ? 's' : ''} actual, remainder forecast
          </span>
        )}
        <select
          value={filter}
          onChange={(e) => setFilter(e.target.value as typeof filter)}
          className="rounded border border-slate-300 bg-white px-2 py-1 text-sm"
        >
          <option value="all">All cost centres</option>
          <option value="submitted">Submitted + approved only</option>
          <option value="approved">Approved only</option>
        </select>
        <span className="text-sm text-slate-500">{includedCcs.length} cost centres included</span>
      </div>

      <div className="overflow-auto rounded-lg border border-slate-300 bg-white">
        <table className="w-full text-xs">
          <thead>
            <tr className="bg-sky-950 text-white">
              <th className="px-2 py-1.5 text-left font-medium">Cost centre</th>
              <th className="px-2 py-1.5 text-left font-medium">Status</th>
              {columns.map((c) => (
                <th key={c.label} className="px-2 py-1.5 text-right font-medium">{c.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <Fragment key={g.label}>
                <tr className="border-t border-slate-200 bg-sky-100/70 text-sky-900">
                  <td colSpan={nCols} className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide">{g.label}</td>
                </tr>
                {g.ccs.map((cc) => {
                  const t = perCcTotals.get(cc.id)
                  return (
                    <tr key={cc.id} className="border-t border-slate-100 hover:bg-sky-50">
                      <td className="px-2 py-1 pl-4">
                        <Link to={`/cc/${cc.code}`} className="font-medium text-sky-700 hover:underline">
                          {cc.code} — {cc.name}
                        </Link>
                      </td>
                      <td className="px-2 py-1"><StatusBadge status={statusOf(cc.id)} /></td>
                      {columns.map((c) => (
                        <td key={c.label} className="num-cell px-2 py-1">{c.render(getFor(t))}</td>
                      ))}
                    </tr>
                  )
                })}
                <tr className="border-t border-slate-200 bg-slate-50 font-semibold text-slate-700">
                  <td colSpan={2} className="px-2 py-1">Total {g.label}</td>
                  {columns.map((c) => (
                    <td key={c.label} className="num-cell px-2 py-1">{c.render(sumOver(g.ccs))}</td>
                  ))}
                </tr>
              </Fragment>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-slate-300 bg-sky-50 font-semibold text-sky-950">
              <td colSpan={2} className="px-2 py-1.5">Total — all cost centres</td>
              {columns.map((c) => (
                <td key={c.label} className="num-cell px-2 py-1.5">{c.render(sumOver(includedCcs))}</td>
              ))}
            </tr>
          </tfoot>
        </table>
      </div>

      <MonthGrid
        rows={rows}
        monthHeaders={monthLabels(cycle.fy_year)}
        contextHeaders={['FY25 Act', 'FY26 Act']}
        labelHeader="Consolidated Income Statement (R)"
        readOnly
      />
    </div>
  )
}
