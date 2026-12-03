import { useCycle } from '../context/CycleContext'
import type { Cycle } from '../lib/types'
import { monthLabel } from '../lib/months'

export function cycleLabel(c: Cycle): string {
  if (c.kind === 'forecast') {
    const through = c.actuals_through && c.actuals_through > 0
      ? ` · act. to ${monthLabel(c.fy_year, c.actuals_through - 1)}` : ''
    return `${c.name} (forecast${through})`
  }
  return `${c.name}${c.status === 'closed' ? ' 🔒' : ''}`
}

export default function CycleSwitcher() {
  const { cycles, cycle, setCycleId } = useCycle()
  if (cycles.length <= 1 && cycle) {
    // nothing to switch between — just show the current one
    return <span className="rounded-md bg-sky-900/40 px-2 py-1 text-xs font-medium text-sky-100">{cycleLabel(cycle)}</span>
  }
  return (
    <label className="flex items-center gap-1 text-xs text-sky-200">
      <span className="hidden sm:inline">Cycle</span>
      <select
        value={cycle?.id ?? ''}
        onChange={(e) => setCycleId(Number(e.target.value))}
        className="rounded-md border border-sky-700 bg-sky-900/50 px-2 py-1 text-xs font-medium text-white focus:outline-none focus:ring-1 focus:ring-sky-400"
      >
        {cycles.map((c) => (
          <option key={c.id} value={c.id} className="text-slate-900">{cycleLabel(c)}</option>
        ))}
      </select>
    </label>
  )
}
