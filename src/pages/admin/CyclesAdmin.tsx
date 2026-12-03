import { useEffect, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { useCycle } from '../../context/CycleContext'
import { cycleLabel } from '../../components/CycleSwitcher'
import { monthLabel, MONTH_KEYS } from '../../lib/months'

// Latest month (1..12, FY basis: 1=Jul) with any posted revenue actual for a FY.
async function detectActualsThrough(fyYear: number): Promise<number> {
  const { data: accs } = await supabase.from('budget_accounts').select('id').eq('section', 'sales')
  const ids = (accs ?? []).map((a) => a.id as number)
  if (!ids.length) return 0
  const { data } = await supabase.from('budget_actuals').select('*').eq('fy_year', fyYear).in('account_id', ids)
  let n = 0
  for (const r of (data ?? []) as Record<string, unknown>[]) {
    for (let i = 11; i >= 0; i--) if (Number(r[MONTH_KEYS[i]]) || 0) { n = Math.max(n, i + 1); break }
  }
  return n
}

export default function CyclesAdmin() {
  const { cycles, cycle, setCycleId, reload } = useCycle()
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  // new budget cycle form
  const budgets = cycles.filter((c) => c.kind === 'budget')
  const forecasts = cycles.filter((c) => c.kind === 'forecast')
  const [name, setName] = useState('')
  const [fyYear, setFyYear] = useState<number>((cycles[0]?.fy_year ?? new Date().getFullYear()) + 1)
  const [cloneFrom, setCloneFrom] = useState<number | ''>(budgets[0]?.id ?? '')
  const [uplift, setUplift] = useState<number>(0)

  // new forecast form
  const [fcBase, setFcBase] = useState<number | ''>(budgets[0]?.id ?? '')
  const [fcThrough, setFcThrough] = useState<number>(0)
  const fcBaseCycle = budgets.find((c) => c.id === fcBase)
  useEffect(() => {
    if (!fcBaseCycle) return
    let cancelled = false
    void detectActualsThrough(fcBaseCycle.fy_year).then((n) => { if (!cancelled) setFcThrough(n) })
    return () => { cancelled = true }
  }, [fcBaseCycle])

  async function run<T>(fn: () => Promise<T>, ok: string) {
    setBusy(true); setErr(null); setMsg(null)
    try { await fn(); await reload(); setMsg(ok) }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const toggleLock = (id: number, status: 'open' | 'closed') =>
    run(async () => {
      const { error } = await supabase.rpc('budget_set_cycle_status', { p_cycle: id, p_status: status === 'open' ? 'closed' : 'open' })
      if (error) throw new Error(error.message)
    }, status === 'open' ? 'Cycle locked.' : 'Cycle unlocked.')

  const deleteCycle = (c: { id: number; name: string }) => {
    if (!window.confirm(`Delete "${c.name}" and all of its figures? This cannot be undone.`)) return
    void run(async () => {
      const { error } = await supabase.rpc('budget_delete_cycle', { p_cycle: c.id })
      if (error) throw new Error(error.message)
      if (cycle?.id === c.id) setCycleId(0)
    }, 'Cycle deleted.')
  }

  const createCycle = () =>
    run(async () => {
      if (!name.trim()) throw new Error('Give the cycle a name (e.g. FY2028).')
      const { data, error } = await supabase.rpc('budget_create_cycle', {
        p_name: name.trim(), p_fy_year: fyYear, p_kind: 'budget',
        p_clone_from: cloneFrom === '' ? null : cloneFrom, p_uplift: uplift,
      })
      if (error) throw new Error(error.message)
      if (typeof data === 'number') setCycleId(data)
      setName('')
    }, 'New cycle created and selected.')

  const createForecast = () =>
    run(async () => {
      if (!fcBaseCycle) throw new Error('Pick a base budget to forecast from.')
      if (fcThrough < 1) throw new Error('No actuals posted yet for that year — nothing to base a forecast on.')
      const nm = `${fcBaseCycle.name} Forecast ${monthLabel(fcBaseCycle.fy_year, fcThrough - 1)}`
      const { data, error } = await supabase.rpc('budget_create_cycle', {
        p_name: nm, p_fy_year: fcBaseCycle.fy_year, p_kind: 'forecast',
        p_clone_from: fcBaseCycle.id, p_uplift: 0, p_actuals_through: fcThrough,
      })
      if (error) throw new Error(error.message)
      if (typeof data === 'number') setCycleId(data)
    }, 'Forecast created and selected.')

  return (
    <div className="space-y-6">
      <div>
        <h2 className="mb-2 text-sm font-semibold text-sky-950">Budget cycles</h2>
        <div className="overflow-auto rounded-lg border border-slate-300 bg-white">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-sky-50 text-sky-900">
                <th className="px-3 py-1.5 text-left font-semibold">Cycle</th>
                <th className="px-3 py-1.5 text-left font-semibold">FY</th>
                <th className="px-3 py-1.5 text-left font-semibold">Kind</th>
                <th className="px-3 py-1.5 text-left font-semibold">Status</th>
                <th className="px-3 py-1.5" />
              </tr>
            </thead>
            <tbody>
              {cycles.map((c) => (
                <tr key={c.id} className={`border-t border-slate-100 ${c.id === cycle?.id ? 'bg-sky-50/50' : ''}`}>
                  <td className="px-3 py-1.5">{cycleLabel(c)}{c.id === cycle?.id && <span className="ml-2 text-xs text-sky-600">· current</span>}</td>
                  <td className="px-3 py-1.5">{c.fy_year}</td>
                  <td className="px-3 py-1.5 capitalize">{c.kind}</td>
                  <td className="px-3 py-1.5">{c.status === 'closed' ? '🔒 locked' : 'open'}</td>
                  <td className="px-3 py-1.5 text-right">
                    {c.id !== cycle?.id && (
                      <button onClick={() => setCycleId(c.id)} className="mr-2 rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-50">Select</button>
                    )}
                    <button onClick={() => void toggleLock(c.id, c.status)} disabled={busy}
                      className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-50 disabled:opacity-50">
                      {c.status === 'open' ? 'Lock' : 'Unlock'}
                    </button>
                    <button onClick={() => deleteCycle(c)} disabled={busy}
                      className="ml-2 rounded border border-red-300 px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50">
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="max-w-xl rounded-lg border border-slate-300 bg-white p-4">
        <h2 className="mb-3 text-sm font-semibold text-sky-950">Create a new budget cycle</h2>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <label className="flex flex-col gap-1">
            <span className="text-slate-500">Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="FY2028"
              className="rounded border border-slate-300 px-2 py-1" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-slate-500">Financial year (ends)</span>
            <input type="number" value={fyYear} onChange={(e) => setFyYear(Number(e.target.value))}
              className="rounded border border-slate-300 px-2 py-1" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-slate-500">Start from</span>
            <select value={cloneFrom} onChange={(e) => setCloneFrom(e.target.value === '' ? '' : Number(e.target.value))}
              className="rounded border border-slate-300 bg-white px-2 py-1">
              <option value="">Blank (no carry-over)</option>
              {budgets.map((c) => <option key={c.id} value={c.id}>Clone {c.name}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-slate-500">Uplift all amounts %</span>
            <input type="number" step="0.1" value={uplift} onChange={(e) => setUplift(Number(e.target.value))}
              disabled={cloneFrom === ''} className="rounded border border-slate-300 px-2 py-1 disabled:bg-slate-100" />
          </label>
        </div>
        <button onClick={() => void createCycle()} disabled={busy}
          className="mt-3 rounded-md bg-sky-800 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-700 disabled:opacity-50">
          {busy ? 'Working…' : 'Create cycle'}
        </button>
        <p className="mt-2 text-xs text-slate-500">
          Cloning copies every branch's staff, vehicles, revenue lines, capex and overheads at the same amounts
          (× the uplift), as a starting point you then adjust. Customers, teams and vehicles are shared, so they are not duplicated.
        </p>
      </div>

      <div className="max-w-xl rounded-lg border border-slate-300 bg-white p-4">
        <h2 className="mb-3 text-sm font-semibold text-sky-950">Create a rolling forecast</h2>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <label className="flex flex-col gap-1">
            <span className="text-slate-500">Base budget</span>
            <select value={fcBase} onChange={(e) => setFcBase(e.target.value === '' ? '' : Number(e.target.value))}
              className="rounded border border-slate-300 bg-white px-2 py-1">
              <option value="">Select…</option>
              {budgets.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-slate-500">Actuals through</span>
            <select value={fcThrough} onChange={(e) => setFcThrough(Number(e.target.value))}
              className="rounded border border-slate-300 bg-white px-2 py-1">
              <option value={0}>None</option>
              {fcBaseCycle && Array.from({ length: 12 }, (_, i) => i + 1).map((mn) => (
                <option key={mn} value={mn}>{monthLabel(fcBaseCycle.fy_year, mn - 1)} ({mn} mo)</option>
              ))}
            </select>
          </label>
        </div>
        <button onClick={() => void createForecast()} disabled={busy || !fcBaseCycle}
          className="mt-3 rounded-md bg-sky-800 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-700 disabled:opacity-50">
          {busy ? 'Working…' : 'Create forecast'}
        </button>
        <p className="mt-2 text-xs text-slate-500">
          A forecast clones the base budget for the same year. In the Summary and Company views the first
          <b> {fcThrough || '—'}</b> month{fcThrough === 1 ? '' : 's'} show as actuals and the rest as your forecast.
          Edit the remaining months on each branch's tabs, or pull the latest payroll run-rate in automatically (below).
        </p>
      </div>

      {forecasts.length > 0 && (
        <div className="max-w-xl rounded-lg border border-slate-300 bg-white p-4">
          <h2 className="mb-1 text-sm font-semibold text-sky-950">Refresh a forecast from the latest actuals</h2>
          <p className="mb-3 text-xs text-slate-500">
            Overwrites the remaining (forecast) months with the latest run-rate: <b>payroll</b> sets each matched
            salary line to the latest monthly CTC (adds joiners, lists anyone no longer on payroll); <b>fleet</b>
            sets fuel / maintenance / lease / toll and cell-phones to the latest fleet month. Run on the finance PC
            in the <code>asi-budget</code> folder — leave off <code>--apply</code> for a dry run first.
          </p>
          <div className="space-y-3">
            {forecasts.map((c) => (
              <div key={c.id} className="text-sm">
                <div className="mb-0.5 text-slate-600">{c.name}{c.status === 'closed' && ' 🔒 (unlock first)'}</div>
                <code className="block overflow-auto rounded bg-slate-900 px-2 py-1 font-mono text-xs text-slate-100">
                  node scripts/refresh-forecast.mjs {c.id} --apply
                </code>
                <code className="mt-1 block overflow-auto rounded bg-slate-900 px-2 py-1 font-mono text-xs text-slate-100">
                  node scripts/refresh-fleet.mjs {c.id} --apply
                </code>
              </div>
            ))}
          </div>
          <p className="mt-3 text-xs text-slate-500">
            Payroll comes from the Payroll app master (a file on the PC); fleet and cell-phones come from the
            shared database. Surveillance tracking and vehicle card-fees/fines stay as budgeted.
          </p>
        </div>
      )}

      {msg && <p className="text-sm text-green-700">{msg}</p>}
      {err && <p className="text-sm text-red-600">{err}</p>}
    </div>
  )
}
