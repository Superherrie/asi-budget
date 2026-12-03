import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from './AuthContext'
import type { Cycle } from '../lib/types'

interface CycleState {
  cycles: Cycle[]
  /** the cycle the user is currently working in */
  cycle: Cycle | null
  loading: boolean
  setCycleId: (id: number) => void
  reload: () => Promise<void>
}

const CycleContext = createContext<CycleState>({
  cycles: [], cycle: null, loading: true, setCycleId: () => {}, reload: async () => {},
})

const STORE_KEY = 'budget.cycleId'
function readStored(): number | null {
  try { const v = localStorage.getItem(STORE_KEY); return v ? Number(v) : null } catch { return null }
}

// Default when nothing is stored: the most recent OPEN budget cycle, else the most recent cycle.
function pickDefault(cycles: Cycle[]): Cycle | null {
  if (!cycles.length) return null
  const openBudget = cycles.find((c) => c.kind === 'budget' && c.status === 'open')
  return openBudget ?? cycles[0]
}

export function CycleProvider({ children }: { children: ReactNode }) {
  const { session } = useAuth()
  const [cycles, setCycles] = useState<Cycle[]>([])
  const [selectedId, setSelectedId] = useState<number | null>(readStored())
  const [loading, setLoading] = useState(true)

  const reload = useCallback(async () => {
    const { data } = await supabase.from('budget_cycles').select('*')
      .order('fy_year', { ascending: false }).order('id', { ascending: false })
    setCycles((data as Cycle[]) ?? [])
    setLoading(false)
  }, [])

  useEffect(() => { if (session) void reload() }, [session, reload])

  // Keep the selection valid: if the stored id is gone, fall back to the default.
  useEffect(() => {
    if (loading || !cycles.length) return
    if (!cycles.some((c) => c.id === selectedId)) {
      const d = pickDefault(cycles)
      setSelectedId(d?.id ?? null)
    }
  }, [cycles, loading, selectedId])

  const setCycleId = useCallback((id: number) => {
    setSelectedId(id)
    try { localStorage.setItem(STORE_KEY, String(id)) } catch { /* ignore */ }
  }, [])

  const cycle = cycles.find((c) => c.id === selectedId) ?? null

  return (
    <CycleContext.Provider value={{ cycles, cycle, loading, setCycleId, reload }}>
      {children}
    </CycleContext.Provider>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export function useCycle() {
  return useContext(CycleContext)
}
