import { useState } from 'react'
import { supabase } from '../../lib/supabase'
import { useCycle } from '../../context/CycleContext'
import { cycleLabel } from '../../components/CycleSwitcher'

export default function CyclesAdmin() {
  const { cycles, cycle, setCycleId, reload } = useCycle()
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  // new budget cycle form
  const budgets = cycles.filter((c) => c.kind === 'budget')
  const [name, setName] = useState('')
  const [fyYear, setFyYear] = useState<number>((cycles[0]?.fy_year ?? new Date().getFullYear()) + 1)
  const [cloneFrom, setCloneFrom] = useState<number | ''>(budgets[0]?.id ?? '')
  const [uplift, setUplift] = useState<number>(0)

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

      {msg && <p className="text-sm text-green-700">{msg}</p>}
      {err && <p className="text-sm text-red-600">{err}</p>}
    </div>
  )
}
