import type { Cycle } from './types'

/** For a forecast cycle, how many leading months are actuals (0 = none / not a forecast). */
export function forecastThrough(cycle: Cycle | null | undefined): number {
  return cycle && cycle.kind === 'forecast' ? (cycle.actuals_through ?? 0) : 0
}

/**
 * Rolling-forecast blend, per account: months 1..n (indices 0..n-1) take the
 * actual figure, months n+1..12 take the forecast detail. Returns `detail`
 * unchanged when n <= 0 (i.e. an ordinary budget cycle).
 */
export function blendForecast(
  n: number,
  detail: Map<number, number[]>,
  actual: Map<number, number[]> | undefined,
): Map<number, number[]> {
  if (n <= 0) return detail
  const out = new Map<number, number[]>()
  const ids = new Set<number>([...detail.keys(), ...(actual?.keys() ?? [])])
  for (const id of ids) {
    const d = detail.get(id)
    const a = actual?.get(id)
    const row: number[] = []
    for (let i = 0; i < 12; i++) row[i] = i < n ? (a?.[i] ?? 0) : (d?.[i] ?? 0)
    out.set(id, row)
  }
  return out
}
