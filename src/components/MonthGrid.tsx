import {
  useCallback, useEffect, useMemo, useRef, useState,
  type ClipboardEvent, type KeyboardEvent, type MouseEvent, type ReactNode,
} from 'react'
import { fmt, fmtPct, parseAmount } from '../lib/format'
import { supabase } from '../lib/supabase'

export type GridRowKind = 'input' | 'section' | 'subtotal' | 'computed' | 'pct'

export interface GridRow {
  key: string
  label: ReactNode
  /** Editable 12-month values. Omit/null for non-editable rows. */
  values?: number[] | null
  /** Display-only 12-month values for computed/subtotal/pct rows. */
  display?: number[] | null
  kind?: GridRowKind
  readOnly?: boolean
  indent?: number
  /** Values for the leading context (history) columns. */
  context?: (number | null)[]
  /** Basis for fill tools, normally FY2026 actual months. */
  fillBasis?: number[]
  /** Cost row: user types positive magnitudes; input is stored as negative. */
  costRow?: boolean
}

export interface CellUpdate {
  rowKey: string
  monthIdx: number
  value: number
}

interface Props {
  rows: GridRow[]
  monthHeaders: string[]
  /** Headers for leading context columns (e.g. "FY25 Total", "FY26 Total"). */
  contextHeaders?: string[]
  /** Optional per-context-column classes for the body cells (e.g. a distinct colour for an actuals column). */
  contextClasses?: string[]
  readOnly?: boolean
  /** Index of the last month of fillBasis that contains actuals (0-11). */
  latestActualIdx?: number
  /** Months before this index (0-11) are actuals on a forecast — shown read-only. */
  editFromMonth?: number
  /** Months before this index (0-11) are hidden entirely (forecast detail grids). */
  hideMonthsBefore?: number
  onChange?: (updates: CellUpdate[]) => void
  labelHeader?: string
  /** Width of the sticky label column (CSS length). Widen it for rich labels. */
  labelWidth?: string
  /** Extra toolbar content rendered to the right of fill tools. */
  toolbarExtra?: ReactNode
  /** Enable per-cell notes stored against this grid. */
  comments?: { cycleId: number; ccId: number; scope: string }
}

interface Sel {
  anchor: { r: number; c: number }
  focus: { r: number; c: number }
}

const rowStyles: Record<GridRowKind, string> = {
  input: '',
  section: 'bg-sky-50 font-semibold text-sky-900',
  subtotal: 'bg-slate-100 font-semibold',
  computed: 'bg-slate-50 text-slate-700',
  pct: 'bg-slate-50 text-slate-500 italic',
}

// sticky label cells need a solid background so scrolling content doesn't show through
const labelStyles: Record<GridRowKind, string> = {
  input: 'bg-white',
  section: 'bg-sky-50',
  subtotal: 'bg-slate-100',
  computed: 'bg-slate-50',
  pct: 'bg-slate-50',
}

export default function MonthGrid({
  rows, monthHeaders, contextHeaders = [], contextClasses = [], readOnly = false,
  latestActualIdx = 11, editFromMonth = 0, hideMonthsBefore = 0, onChange, labelHeader = '', labelWidth = '13rem', toolbarExtra, comments,
}: Props) {
  const firstCol = Math.min(11, Math.max(0, hideMonthsBefore))
  const labelCol = { width: labelWidth, minWidth: labelWidth, maxWidth: labelWidth }

  // ----- per-cell notes -----
  const [notes, setNotes] = useState<Map<string, string>>(new Map())
  const [notePop, setNotePop] = useState<{ rowKey: string; month: number; text: string; x: number; y: number } | null>(null)
  const noteKey = (rowKey: string, c: number) => `${rowKey}:${c + 1}`

  useEffect(() => {
    if (!comments) return
    let cancelled = false
    void supabase.from('budget_cell_comments')
      .select('row_key, month, body')
      .eq('cycle_id', comments.cycleId).eq('cost_centre_id', comments.ccId).eq('scope', comments.scope)
      .then(({ data }) => {
        if (cancelled) return
        const m = new Map<string, string>()
        for (const r of (data ?? []) as Record<string, unknown>[]) m.set(`${r.row_key}:${r.month}`, r.body as string)
        setNotes(m)
      })
    return () => { cancelled = true }
  }, [comments?.cycleId, comments?.ccId, comments?.scope])

  function openNote(rowKey: string, c: number, e: MouseEvent) {
    if (!comments || readOnly) return
    e.preventDefault()
    setNotePop({ rowKey, month: c + 1, text: notes.get(noteKey(rowKey, c)) ?? '', x: e.clientX, y: e.clientY })
  }

  async function saveNote(override?: string) {
    if (!comments || !notePop) return
    const body = (override ?? notePop.text).trim()
    const k = `${notePop.rowKey}:${notePop.month}`
    if (!body) {
      await supabase.from('budget_cell_comments').delete()
        .eq('cycle_id', comments.cycleId).eq('cost_centre_id', comments.ccId)
        .eq('scope', comments.scope).eq('row_key', notePop.rowKey).eq('month', notePop.month)
      setNotes((m) => { const n = new Map(m); n.delete(k); return n })
    } else {
      await supabase.from('budget_cell_comments').upsert(
        { cycle_id: comments.cycleId, cost_centre_id: comments.ccId, scope: comments.scope, row_key: notePop.rowKey, month: notePop.month, body, updated_at: new Date().toISOString() },
        { onConflict: 'cycle_id,cost_centre_id,scope,row_key,month' },
      )
      setNotes((m) => new Map(m).set(k, body))
    }
    setNotePop(null)
  }
  const [sel, setSel] = useState<Sel | null>(null)
  const [editing, setEditing] = useState<{ r: number; c: number; text: string } | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)

  const editableRows = useMemo(
    () => rows.map((row, i) => ({ row, i })).filter(({ row }) => row.values && !row.readOnly && !readOnly),
    [rows, readOnly],
  )
  const isEditable = useCallback(
    (r: number) => !readOnly && !!rows[r]?.values && !rows[r]?.readOnly,
    [rows, readOnly],
  )
  // On a forecast the elapsed months (before editFromMonth) show actuals and are read-only.
  const cellEditable = useCallback(
    (r: number, c: number) => isEditable(r) && c >= Math.max(editFromMonth, firstCol),
    [isEditable, editFromMonth, firstCol],
  )

  const selRect = useMemo(() => {
    if (!sel) return null
    return {
      r1: Math.min(sel.anchor.r, sel.focus.r),
      r2: Math.max(sel.anchor.r, sel.focus.r),
      c1: Math.min(sel.anchor.c, sel.focus.c),
      c2: Math.max(sel.anchor.c, sel.focus.c),
    }
  }, [sel])

  const inSel = useCallback(
    (r: number, c: number) =>
      !!selRect && r >= selRect.r1 && r <= selRect.r2 && c >= selRect.c1 && c <= selRect.c2,
    [selRect],
  )

  function commitEdit(move?: { dr: number; dc: number }) {
    if (!editing) return
    let v = parseAmount(editing.text)
    if (v !== null && rows[editing.r].costRow) v = -Math.abs(v)
    if (v !== null && onChange) {
      onChange([{ rowKey: rows[editing.r].key, monthIdx: editing.c, value: v }])
    }
    const { r, c } = editing
    setEditing(null)
    if (move) moveFocus(r, c, move.dr, move.dc)
    containerRef.current?.focus()
  }

  function moveFocus(r: number, c: number, dr: number, dc: number) {
    let nr = r + dr
    const nc = Math.min(11, Math.max(firstCol, c + dc))
    // skip non-editable rows vertically
    while (nr >= 0 && nr < rows.length && !isEditable(nr)) nr += dr || 1
    if (nr < 0 || nr >= rows.length) nr = r
    setSel({ anchor: { r: nr, c: nc }, focus: { r: nr, c: nc } })
  }

  function startEdit(r: number, c: number, initial?: string) {
    if (!cellEditable(r, c)) return
    const cur = rows[r].values![c]
    // cost rows are edited as positive magnitudes
    const shown = rows[r].costRow ? Math.abs(cur) : cur
    setEditing({ r, c, text: initial ?? (shown === 0 ? '' : String(shown)) })
  }

  // ----- clipboard -----
  function onCopy(e: ClipboardEvent) {
    if (!selRect || editing) return
    e.preventDefault()
    const lines: string[] = []
    for (let r = selRect.r1; r <= selRect.r2; r++) {
      if (!rows[r].values && !rows[r].display) continue
      const vals = rows[r].values ?? rows[r].display!
      const cells: string[] = []
      for (let c = selRect.c1; c <= selRect.c2; c++) cells.push(String(vals[c] ?? 0))
      lines.push(cells.join('\t'))
    }
    e.clipboardData.setData('text/plain', lines.join('\n'))
  }

  function onPaste(e: ClipboardEvent) {
    if (!sel || editing || readOnly) return
    e.preventDefault()
    const text = e.clipboardData.getData('text/plain')
    if (!text) return
    const matrix = text
      .replace(/\r/g, '')
      .split('\n')
      .filter((l, i, a) => !(i === a.length - 1 && l === ''))
      .map((l) => l.split('\t').map((cell) => parseAmount(cell)))
    const start = { r: Math.min(sel.anchor.r, sel.focus.r), c: Math.min(sel.anchor.c, sel.focus.c) }
    const updates: CellUpdate[] = []
    // single value pasted into a larger selection fills the whole selection
    if (matrix.length === 1 && matrix[0].length === 1 && selRect &&
        (selRect.r2 > selRect.r1 || selRect.c2 > selRect.c1)) {
      const v = matrix[0][0]
      if (v !== null) {
        for (let r = selRect.r1; r <= selRect.r2; r++) {
          if (!isEditable(r)) continue
          const val = rows[r].costRow ? -Math.abs(v) : v
          for (let c = selRect.c1; c <= selRect.c2; c++) if (cellEditable(r, c)) updates.push({ rowKey: rows[r].key, monthIdx: c, value: val })
        }
      }
    } else {
      let r = start.r
      for (const line of matrix) {
        while (r < rows.length && !isEditable(r)) r++
        if (r >= rows.length) break
        line.forEach((v, j) => {
          const c = start.c + j
          if (v !== null && c <= 11 && cellEditable(r, c)) updates.push({ rowKey: rows[r].key, monthIdx: c, value: rows[r].costRow ? -Math.abs(v) : v })
        })
        r++
      }
    }
    if (updates.length && onChange) onChange(updates)
  }

  // ----- keyboard -----
  function onKeyDown(e: KeyboardEvent) {
    if (editing) return
    if (!sel) return
    const { r, c } = sel.focus
    const nav: Record<string, [number, number]> = {
      ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
      Tab: [0, e.shiftKey ? -1 : 1], Enter: [1, 0],
    }
    if (nav[e.key]) {
      e.preventDefault()
      const [dr, dc] = nav[e.key]
      if (e.shiftKey && e.key.startsWith('Arrow')) {
        const nr = Math.min(rows.length - 1, Math.max(0, r + dr))
        const nc = Math.min(11, Math.max(firstCol, c + dc))
        setSel({ anchor: sel.anchor, focus: { r: nr, c: nc } })
      } else {
        moveFocus(r, c, dr, dc)
      }
      return
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault()
      if (!selRect || !onChange || readOnly) return
      const updates: CellUpdate[] = []
      for (let rr = selRect.r1; rr <= selRect.r2; rr++) {
        if (!isEditable(rr)) continue
        for (let cc = selRect.c1; cc <= selRect.c2; cc++) if (cellEditable(rr, cc)) updates.push({ rowKey: rows[rr].key, monthIdx: cc, value: 0 })
      }
      if (updates.length) onChange(updates)
      return
    }
    if (e.key === 'F2') {
      e.preventDefault()
      startEdit(r, c)
      return
    }
    // start typing a number
    if (/^[-\d.,(]$/.test(e.key) && !e.ctrlKey && !e.metaKey) {
      e.preventDefault()
      startEdit(r, c, e.key)
    }
  }

  // ----- fill tools -----
  const hasSelection = !!selRect && editableRows.some(({ i }) => i >= selRect.r1 && i <= selRect.r2)

  function applyFill(maker: (row: GridRow) => number[] | null) {
    if (!selRect || !onChange) return
    const updates: CellUpdate[] = []
    for (let r = selRect.r1; r <= selRect.r2; r++) {
      if (!isEditable(r)) continue
      const vals = maker(rows[r])
      if (!vals) continue
      vals.forEach((v, c) => { if (cellEditable(r, c)) updates.push({ rowKey: rows[r].key, monthIdx: c, value: Math.round(v * 100) / 100 }) })
    }
    if (updates.length) onChange(updates)
    containerRef.current?.focus()
  }

  const fillActions = [
    {
      label: 'Avg of actuals',
      title: 'Fill all 12 months with the average of last year’s actual months',
      run: () =>
        applyFill((row) => {
          const b = row.fillBasis
          if (!b) return null
          const n = latestActualIdx + 1
          const avg = b.slice(0, n).reduce((s, v) => s + v, 0) / n
          return Array(12).fill(avg)
        }),
    },
    {
      label: 'Latest month',
      title: 'Fill all 12 months with the most recent actual month',
      run: () => applyFill((row) => (row.fillBasis ? Array(12).fill(row.fillBasis[latestActualIdx]) : null)),
    },
    {
      label: 'Copy actuals',
      title: 'Copy last year’s actual months into the budget',
      run: () => applyFill((row) => row.fillBasis ?? null),
    },
    {
      label: '% increase',
      title: 'Last year’s actuals plus a percentage',
      run: () => {
        const s = window.prompt('Percentage increase on last year’s actuals (e.g. 6 or -5):')
        if (s === null) return
        const pct = Number(s)
        if (!isFinite(pct)) return
        applyFill((row) => row.fillBasis?.map((v) => v * (1 + pct / 100)) ?? null)
      },
    },
    {
      label: 'Set amount',
      title: 'Fill all 12 months with a specific amount',
      run: () => {
        const s = window.prompt('Amount per month:')
        if (s === null) return
        const v = parseAmount(s)
        if (v === null) return
        applyFill((row) => Array(12).fill(row.costRow ? -Math.abs(v) : v))
      },
    },
    {
      label: 'Spread annual',
      title: 'Spread an annual total evenly over 12 months',
      run: () => {
        const s = window.prompt('Annual total to spread over 12 months:')
        if (s === null) return
        const v = parseAmount(s)
        if (v === null) return
        applyFill((row) => Array(12).fill(row.costRow ? -Math.abs(v / 12) : v / 12))
      },
    },
  ]

  // deselect when rows identity changes drastically
  useEffect(() => {
    setSel(null)
    setEditing(null)
  }, [rows.length])

  useEffect(() => {
    const up = () => (dragging.current = false)
    window.addEventListener('mouseup', up)
    return () => window.removeEventListener('mouseup', up)
  }, [])

  const nCtx = contextHeaders.length

  return (
    <div>
      {!readOnly && (
        <div className="mb-2 flex flex-wrap items-center gap-1">
          <span className="mr-1 text-xs font-medium uppercase tracking-wide text-slate-400">Fill selected:</span>
          {fillActions.map((a) => (
            <button
              key={a.label}
              title={a.title}
              disabled={!hasSelection}
              onClick={a.run}
              className="rounded border border-slate-300 bg-white px-2 py-1 text-xs hover:bg-sky-50 disabled:opacity-40"
            >
              {a.label}
            </button>
          ))}
          <span className="ml-2 text-xs text-slate-400">Ctrl+C / Ctrl+V to copy &amp; paste (incl. from Excel)</span>
          {comments && <span className="text-xs text-slate-400">· right-click a cell to add a note</span>}
          {toolbarExtra && <span className="ml-auto">{toolbarExtra}</span>}
        </div>
      )}
      <div
        ref={containerRef}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onCopy={onCopy}
        onPaste={onPaste}
        className="max-h-[70vh] overflow-auto rounded-lg border border-slate-300 bg-white outline-none focus:ring-2 focus:ring-sky-300"
      >
        <table className="w-full border-collapse text-xs">
          <thead className="sticky top-0 z-10">
            <tr className="bg-sky-950 text-white">
              <th style={labelCol} className="sticky left-0 z-20 bg-sky-950 px-2 py-1.5 text-left font-medium">{labelHeader}</th>
              {contextHeaders.map((h, ci) => (
                <th key={h} className={`min-w-16 px-1 py-1.5 text-right font-medium ${contextClasses[ci] ? 'text-violet-200' : 'text-sky-300'}`}>{h}</th>
              ))}
              {monthHeaders.map((h, i) => (i < firstCol ? null : (
                <th key={h} className="min-w-16 px-1 py-1.5 text-right font-medium">{h}</th>
              )))}
              <th className="min-w-16 px-1 py-1.5 text-right font-medium">Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => {
              const kind = row.kind ?? 'input'
              const vals = row.values ?? row.display ?? null
              const total = vals ? vals.reduce((s, v, i) => (i < firstCol ? s : s + v), 0) : null
              const fmtCell = kind === 'pct' ? fmtPct : fmt
              return (
                <tr key={row.key} className={`border-t border-slate-100 ${rowStyles[kind]}`}>
                  <td
                    className={`sticky left-0 z-[5] break-words border-r border-slate-200 px-2 py-1 ${labelStyles[kind]}`}
                    style={{ ...labelCol, paddingLeft: `${8 + (row.indent ?? 0) * 14}px` }}
                  >
                    {row.label}
                  </td>
                  {Array.from({ length: nCtx }).map((_, ci) => (
                    <td key={ci} className={`num-cell px-1 py-1 ${contextClasses[ci] ?? 'text-slate-400'}`}>
                      {row.context?.[ci] != null ? fmtCell(row.context[ci]) : ''}
                    </td>
                  ))}
                  {kind === 'section' ? (
                    <td colSpan={12 - firstCol + 1} className="px-1 py-1" />
                  ) : (
                    <>
                      {Array.from({ length: 12 }).map((_, c) => {
                        if (c < firstCol) return null
                        const editable = isEditable(r)
                        const editHere = cellEditable(r, c)
                        const isEditingCell = editing && editing.r === r && editing.c === c
                        const focused = sel && sel.focus.r === r && sel.focus.c === c
                        const note = comments ? notes.get(noteKey(row.key, c)) : undefined
                        return (
                          <td
                            key={c}
                            title={note ?? (editable && !editHere ? 'Actual — read-only' : undefined)}
                            className={`num-cell relative border-l border-slate-100 px-1 py-1 ${
                              editHere ? 'cursor-cell' : 'text-slate-400'
                            } ${editable && !editHere ? 'bg-slate-50 italic' : ''} ${editHere && !inSel(r, c) ? 'bg-amber-50 hover:bg-amber-100' : ''} ${inSel(r, c) && editable ? 'bg-sky-100' : ''} ${
                              focused && editable ? 'ring-2 ring-inset ring-sky-500' : ''
                            }`}
                            onContextMenu={editHere ? (e) => openNote(row.key, c, e) : undefined}
                            onMouseDown={(e) => {
                              if (!editable) return
                              if (editing) commitEdit()
                              dragging.current = true
                              if (e.shiftKey && sel) setSel({ anchor: sel.anchor, focus: { r, c } })
                              else setSel({ anchor: { r, c }, focus: { r, c } })
                              containerRef.current?.focus()
                              e.preventDefault()
                            }}
                            onMouseOver={() => {
                              if (dragging.current && sel && editable) setSel({ anchor: sel.anchor, focus: { r, c } })
                            }}
                            onDoubleClick={() => startEdit(r, c)}
                          >
                            {isEditingCell ? (
                              <input
                                autoFocus
                                value={editing.text}
                                onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                                onBlur={() => commitEdit()}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') { e.preventDefault(); commitEdit({ dr: 1, dc: 0 }) }
                                  else if (e.key === 'Tab') { e.preventDefault(); commitEdit({ dr: 0, dc: e.shiftKey ? -1 : 1 }) }
                                  else if (e.key === 'Escape') { setEditing(null); containerRef.current?.focus() }
                                  e.stopPropagation()
                                }}
                                className="w-full bg-white text-right outline-none"
                              />
                            ) : vals ? (
                              fmtCell(vals[c])
                            ) : (
                              ''
                            )}
                            {note && (
                              <span aria-hidden className="pointer-events-none absolute right-0 top-0 h-0 w-0 border-l-[6px] border-t-[6px] border-l-transparent border-t-amber-500" />
                            )}
                          </td>
                        )
                      })}
                      <td className="num-cell border-l border-slate-200 px-1 py-1 font-medium">
                        {total != null && kind !== 'pct' ? fmt(total) : ''}
                      </td>
                    </>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {notePop && (
        <>
          <div className="fixed inset-0 z-40" onMouseDown={() => setNotePop(null)} />
          <div
            className="fixed z-50 w-64 rounded-md border border-slate-300 bg-white p-2 shadow-lg"
            style={{ left: Math.min(notePop.x, window.innerWidth - 270), top: Math.min(notePop.y, window.innerHeight - 150) }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <p className="mb-1 text-[11px] font-semibold text-slate-500">Note</p>
            <textarea
              autoFocus
              value={notePop.text}
              onChange={(e) => setNotePop({ ...notePop, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setNotePop(null)
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void saveNote()
              }}
              rows={3}
              placeholder="Add a note for this cell…"
              className="w-full resize-none rounded border border-slate-300 p-1.5 text-xs outline-none focus:ring-1 focus:ring-sky-400"
            />
            <div className="mt-1 flex items-center gap-2">
              <button onClick={() => void saveNote()} className="rounded bg-sky-800 px-2 py-1 text-xs font-medium text-white hover:bg-sky-700">Save</button>
              {notes.has(`${notePop.rowKey}:${notePop.month}`) && (
                <button onClick={() => void saveNote('')} className="text-xs text-red-500 hover:text-red-700">Remove</button>
              )}
              <button onClick={() => setNotePop(null)} className="ml-auto text-xs text-slate-400 hover:text-slate-600">Cancel</button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
