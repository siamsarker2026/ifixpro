'use client'

import { useState, useEffect, useMemo, useRef } from 'react'
import { supabase } from '@/lib/supabase'
import { GLASS_STATUSES, glassCountsWithManual, isManualGlassStatus, parseGlassManualQuantity, type ManualGlassStatus } from '@/lib/glassEfficiency'
import { otherWorkByTechnician } from '@/lib/repairOtherWork'
import * as XLSX from 'xlsx'
import jsPDF from 'jspdf'
import autoTable, { type CellHookData } from 'jspdf-autotable'

// Asia/Dubai is a fixed UTC+4 offset (no DST), same approach as the
// Repair Request Lists page, so "a day" means the same thing on both pages.
const DUBAI_OFFSET_MS = 4 * 60 * 60 * 1000

function getDubaiDayRangeUTC(dateStr: string) {
  const [year, month, day] = dateStr.split('-').map(Number)
  const startUTC = new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - DUBAI_OFFSET_MS)
  const endUTC = new Date(startUTC.getTime() + 24 * 60 * 60 * 1000)
  return { startISO: startUTC.toISOString(), endISO: endUTC.toISOString() }
}

function shiftDateStr(dateStr: string, deltaDays: number) {
  const [year, month, day] = dateStr.split('-').map(Number)
  const d = new Date(Date.UTC(year, month - 1, day))
  d.setUTCDate(d.getUTCDate() + deltaDays)
  return d.toISOString().split('T')[0]
}

function dubaiToday() {
  return new Date(Date.now() + DUBAI_OFFSET_MS).toISOString().split('T')[0]
}

// PostgREST returns at most 1000 rows per request, so read in pages.
async function fetchAll(build: (from: number, to: number) => any) {
  const PAGE = 1000
  const rows: any[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1)
    if (error) return { data: rows, error }
    rows.push(...(data || []))
    if (!data || data.length < PAGE) break
  }
  return { data: rows, error: null }
}

const norm = (s: any) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ')

// What the admin types in the manual efficiency box: "50", "50%" or "absent".
function parseManual(raw: string): { empty: boolean; absent: boolean; pct: number | null; valid: boolean } {
  const t = raw.trim().toLowerCase()
  if (t === '') return { empty: true, absent: false, pct: null, valid: true }
  if (t.startsWith('abs')) return { empty: false, absent: true, pct: null, valid: true }
  const n = Number(t.replace('%', '').trim())
  if (!Number.isFinite(n) || n < 0 || n > 999) return { empty: false, absent: false, pct: null, valid: false }
  return { empty: false, absent: false, pct: Math.round(n * 10) / 10, valid: true }
}

function manualToText(rec: any) {
  if (!rec) return ''
  if (rec.is_absent) return 'Absent'
  if (rec.manual_pct === null || rec.manual_pct === undefined) return ''
  return `${Number(rec.manual_pct)}%`
}

const NO_TECH = '__none'
const GLASS_SERVICE_NAMES = ['Opening for glass', 'Closing for glass', 'Clay filling', 'Water tape remove']
type GlassManualQuantities = Record<string, Partial<Record<ManualGlassStatus, number>>>
type GlassManualRow = { technician_id: string; status: ManualGlassStatus; quantity: number }

async function fetchGlassManual(date: string): Promise<{ rows: GlassManualRow[]; error: string | null }> {
  try {
    const response = await fetch(`/api/reports/efficiency/glass-manual?date=${encodeURIComponent(date)}`, { cache: 'no-store' })
    const result = await response.json()
    if (!response.ok) return { rows: [], error: result.error || 'Could not load Glass manual quantities.' }
    if (!Array.isArray(result.rows)) return { rows: [], error: 'Invalid Glass manual quantities returned by the server.' }
    return { rows: result.rows, error: null }
  } catch (error) {
    return { rows: [], error: error instanceof Error ? error.message : 'Could not load Glass manual quantities.' }
  }
}

export default function DailyWorkEfficiencyPage() {
  const [selectedDate, setSelectedDate] = useState<string>(dubaiToday())
  const [teamTab, setTeamTab] = useState<'repair' | 'glass'>('repair')
  const [loading, setLoading] = useState(true)
  const [initialLoading, setInitialLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState('')
  const [manualSetupMsg, setManualSetupMsg] = useState('')

  const [technicians, setTechnicians] = useState<any[]>([])
  const [services, setServices] = useState<any[]>([])
  const [targets, setTargets] = useState<any[]>([])
  const [receivedItems, setReceivedItems] = useState<any[]>([])
  const [pendingItems, setPendingItems] = useState<any[]>([])
  const [otherWork, setOtherWork] = useState<Record<string, string>>({})
  const [otherWorkLoading, setOtherWorkLoading] = useState(true)
  const [otherWorkError, setOtherWorkError] = useState('')
  const otherWorkRequest = useRef(0)
  const [efficiencyRecs, setEfficiencyRecs] = useState<Record<string, any>>({})
  const [effDraft, setEffDraft] = useState<Record<string, string>>({})
  const [glassItems, setGlassItems] = useState<any[]>([])
  const [glassListTechnician, setGlassListTechnician] = useState('ALL')
  const [glassListStatus, setGlassListStatus] = useState('ALL')
  const [glassManual, setGlassManual] = useState<GlassManualQuantities>({})
  const [glassDraft, setGlassDraft] = useState<Record<string, string>>({})
  const [glassManualReady, setGlassManualReady] = useState(false)
  const [glassManualError, setGlassManualError] = useState('')
  const [glassSaving, setGlassSaving] = useState(false)
  const selectedDateRef = useRef(selectedDate)

  async function fetchData() {
    setLoading(true)
    setErrorMsg('')
    setManualSetupMsg('')
    setGlassManualReady(false)
    setGlassManualError('')
    const { startISO, endISO } = getDubaiDayRangeUTC(selectedDate)

    const [
      techRes,
      servicesRes,
      targetsRes,
      receivedRes,
      pendingRes,
      effRes,
      glassManualRes
    ] = await Promise.all([
      supabase.from('technicians_vendors').select('id, name, type').order('name', { ascending: true }),
      supabase.from('services').select('id, name'),
      supabase.from('daily_targets').select('*').order('created_at', { ascending: false }),
      // Output of the day: items received during the selected Dubai day.
      fetchAll((from, to) =>
        supabase.from('repair_request_items')
          .select('id, imei, technician_id, service_ids, model, current_status, received_at')
          .gte('received_at', startISO).lt('received_at', endISO)
          .order('id').range(from, to)
      ),
      // Pending at the END of the day: assigned before the day ended and not
      // received yet (same rule as the Repair Request Lists page).
      fetchAll((from, to) =>
        supabase.from('repair_request_items')
          .select('id, technician_id')
          .lt('created_at', endISO)
          .or(`received_at.is.null,received_at.gte.${endISO}`)
          .order('id').range(from, to)
      ),
      supabase.from('daily_efficiency').select('*').eq('work_date', selectedDate),
      fetchGlassManual(selectedDate)
    ])

    if (selectedDateRef.current !== selectedDate) return
    const firstError = techRes.error || servicesRes.error || receivedRes.error || pendingRes.error
    if (firstError) {
      setErrorMsg(firstError.message)
      setLoading(false)
      setInitialLoading(false)
      return
    }

    const invalidGlassRow = glassManualRes.rows.some(row =>
      !isManualGlassStatus(row.status) || !Number.isInteger(row.quantity) || row.quantity < 0)
    if (glassManualRes.error || invalidGlassRow) {
      setGlassManual({})
      setGlassManualError(`${glassManualRes.error || 'Invalid Glass manual quantities returned by the server.'} Showing scanned counts only; manual quantities and Glass export are unavailable.`)
    } else {
      const quantities: GlassManualQuantities = {}
      glassManualRes.rows.forEach(row => {
        quantities[row.technician_id] ||= {}
        quantities[row.technician_id][row.status] = row.quantity
      })
      setGlassManual(quantities)
      setGlassManualReady(true)
    }

    setTechnicians(techRes.data || [])
    const allServices = servicesRes.data || []
    setServices(allServices)
    setTargets(targetsRes.data || [])
    const glassServiceIds = new Set(allServices
      .filter((s: any) => ['Opening for glass', 'Closing for glass', 'Clay filling', 'Water tape remove'].includes(s.name))
      .map((s: any) => s.id))
    const glassIds = new Set(allServices
      .filter((s: any) => GLASS_SERVICE_NAMES.includes(s.name))
      .map((s: any) => s.id))
    setGlassItems((receivedRes.data || []).filter((item: any) =>
      (item.service_ids || []).some((id: string) => glassIds.has(id))))
    setReceivedItems((receivedRes.data || []).filter((item: any) =>
      !(item.service_ids || []).some((id: string) => glassServiceIds.has(id))))
    setPendingItems((pendingRes.data || []).filter((item: any) =>
      !(item.service_ids || []).some((id: string) => glassServiceIds.has(id))))

    if (effRes.error) {
      setManualSetupMsg('Manual efficiency is not set up yet: run daily-efficiency-setup.sql in the main Supabase project. (' + effRes.error.message + ')')
      setEfficiencyRecs({})
    } else {
      const recs: Record<string, any> = {}
      ;(effRes.data || []).forEach((r: any) => { recs[r.technician_id] = r })
      setEfficiencyRecs(recs)
    }

    setLoading(false)
    setInitialLoading(false)
  }

  async function refreshOtherWork(date: string) {
    const requestId = ++otherWorkRequest.current
    setOtherWorkLoading(true)
    setOtherWorkError('')
    try {
      const response = await fetch(`/api/reports/efficiency/other-work?date=${encodeURIComponent(date)}`, { cache: 'no-store' })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not load other work')
      const remarks = otherWorkByTechnician(result.rows)
      if (requestId === otherWorkRequest.current && date === selectedDateRef.current) setOtherWork(remarks)
    } catch (error) {
      if (requestId === otherWorkRequest.current && date === selectedDateRef.current) {
        setOtherWork({})
        setOtherWorkError(error instanceof Error ? error.message : 'Could not load other work')
      }
    } finally {
      if (requestId === otherWorkRequest.current && date === selectedDateRef.current) setOtherWorkLoading(false)
    }
  }

  useEffect(() => {
    setEffDraft({})
    setGlassDraft({})
    fetchData()
    setOtherWork({})
    void refreshOtherWork(selectedDate)
    const refresh = () => {
      if (document.visibilityState === 'visible') void refreshOtherWork(selectedDate)
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      otherWorkRequest.current += 1
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [selectedDate])

  const pivot = useMemo(() => {
    const serviceName = new Map<string, string>(services.map((s: any) => [s.id, s.name]))
    const techName = new Map<string, string>(technicians.map((t: any) => [t.id, t.name]))

    // Daily Target lookup by service name (newest first, as loaded).
    const targetsByJob = new Map<string, any[]>()
    targets.forEach((t: any) => {
      const key = norm(t.job_name)
      if (!targetsByJob.has(key)) targetsByJob.set(key, [])
      targetsByJob.get(key)!.push(t)
    })

    // Pieces one unit of this job uses up of a full day: 1 / daily capacity.
    // Prefers the target for the same model (and one that lists this
    // technician); if the model has no target it averages that job's targets.
    function unitLoad(name: string, model: string, tech: string): number | null {
      const list = targetsByJob.get(norm(name))
      if (!list || list.length === 0) return null
      const sameModel = list.filter(t => norm(t.model) === norm(model))
      let pool = sameModel.length > 0 ? sameModel : list
      const withTech = pool.filter(t => norm(t.technician_names).split(/\s*,\s*/).includes(norm(tech)))
      if (withTech.length > 0) pool = withTech
      const loads = (sameModel.length > 0 ? [pool[0]] : pool)
        .map(t => Number(t.daily_capacity_pieces))
        .filter(c => c > 0)
        .map(c => 1 / c)
      if (loads.length === 0) return null
      return loads.reduce((a, b) => a + b, 0) / loads.length
    }

    type Row = { label: string; perTech: Map<string, number>; total: number }
    const rows = new Map<string, Row>()
    const outputByTech = new Map<string, number>()
    const rejectedByTech = new Map<string, number>()
    const loadByTech = new Map<string, number>()
    const uncoveredByTech = new Map<string, number>()
    const coveredByTech = new Map<string, number>()

    receivedItems.forEach((item: any) => {
      const tid = item.technician_id && techName.has(item.technician_id) ? item.technician_id : NO_TECH
      if (item.current_status === 'Rejected') {
        rejectedByTech.set(tid, (rejectedByTech.get(tid) || 0) + 1)
        return
      }
      const names: string[] = (item.service_ids || []).map((id: string) => serviceName.get(id) || 'Unknown Service')
      names.sort((a, b) => a.localeCompare(b))
      const label = names.length > 0 ? names.join(' + ') : '(No service)'
      const key = norm(label)
      if (!rows.has(key)) rows.set(key, { label, perTech: new Map(), total: 0 })
      const row = rows.get(key)!
      row.perTech.set(tid, (row.perTech.get(tid) || 0) + 1)
      row.total += 1
      outputByTech.set(tid, (outputByTech.get(tid) || 0) + 1)

      // Auto efficiency: every service in the item needs a Daily Target.
      const who = tid === NO_TECH ? '' : (techName.get(tid) || '')
      const loads = names.map(n => unitLoad(n, item.model, who))
      if (names.length > 0 && loads.every(l => l !== null)) {
        loadByTech.set(tid, (loadByTech.get(tid) || 0) + (loads as number[]).reduce((a, b) => a + b, 0))
        coveredByTech.set(tid, (coveredByTech.get(tid) || 0) + 1)
      } else {
        uncoveredByTech.set(tid, (uncoveredByTech.get(tid) || 0) + 1)
      }
    })

    const pendingByTech = new Map<string, number>()
    pendingItems.forEach((item: any) => {
      const tid = item.technician_id && techName.has(item.technician_id) ? item.technician_id : NO_TECH
      pendingByTech.set(tid, (pendingByTech.get(tid) || 0) + 1)
    })

    // Show a technician column only if they have something for this day.
    const active = (tid: string) =>
      (outputByTech.get(tid) || 0) > 0 ||
      (pendingByTech.get(tid) || 0) > 0 ||
      (rejectedByTech.get(tid) || 0) > 0 ||
      !!otherWork[tid] ||
      !!efficiencyRecs[tid]
    const cols: { id: string; name: string }[] = technicians
      .filter((t: any) => t.type !== 'glass' && active(t.id))
      .map((t: any) => ({ id: t.id, name: t.name }))
    if (active(NO_TECH)) cols.push({ id: NO_TECH, name: 'Unassigned' })

    const sortedRows = Array.from(rows.values()).sort((a, b) => a.label.localeCompare(b.label))
    const sum = (m: Map<string, number>) => cols.reduce((a, c) => a + (m.get(c.id) || 0), 0)

    return {
      cols,
      rows: sortedRows,
      outputByTech, pendingByTech, rejectedByTech,
      coveredByTech, uncoveredByTech,
      autoPct: (tid: string): number | null =>
        (coveredByTech.get(tid) || 0) > 0 ? Math.round((loadByTech.get(tid) || 0) * 100) : null,
      totalOutput: sum(outputByTech),
      totalPending: sum(pendingByTech),
      totalRejected: sum(rejectedByTech)
    }
  }, [receivedItems, pendingItems, technicians, services, targets, otherWork, efficiencyRecs])

  const glassRows = useMemo(() => technicians
    .filter((t: any) => t.type === 'glass')
    .map((t: any) => {
      const scanned = Object.fromEntries(GLASS_STATUSES.map(status => [status, 0]))
      glassItems
        .filter((item: any) => item.technician_id === t.id)
        .forEach((item: any) => {
          if (GLASS_STATUSES.some(status => status === item.current_status)) scanned[item.current_status]++
        })
      const manual = glassManual[t.id] || {}
      const counts = glassCountsWithManual(scanned, manual)
      return { technician: t, scanned, manual, counts, total: Object.values(counts).reduce((sum, n) => sum + n, 0) }
    }), [glassItems, technicians, glassManual])

  const glassServiceName = new Map<string, string>(
    services.filter((s: any) => GLASS_SERVICE_NAMES.includes(s.name)).map((s: any) => [s.id, s.name])
  )
  const glassTechnicians = technicians.filter((t: any) => t.type === 'glass')
  const glassListItems = glassItems.filter((item: any) =>
    (glassListTechnician === 'ALL' || item.technician_id === glassListTechnician) &&
    (glassListStatus === 'ALL' || item.current_status === glassListStatus)
  )

  function exportGlassToExcel() {
    const rows = glassRows.map(row => ({
      Technician: row.technician.name,
      ...Object.fromEntries(GLASS_STATUSES.map(status => [status, row.counts[status] || 0])),
      Total: row.total,
      ...Object.fromEntries(GLASS_STATUSES.filter(isManualGlassStatus).map(status => [`${status} (manual)`, row.manual[status] || 0])),
    }))
    const ws = XLSX.utils.json_to_sheet(rows)
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Glass Efficiency')
    XLSX.writeFile(wb, `Glass_Work_Efficiency_${selectedDate}.xlsx`)
  }

  async function saveGlassManual(technicianId: string, status: ManualGlassStatus, value: string) {
    const key = `${technicianId}|${status}`
    const quantity = parseGlassManualQuantity(value)
    if (quantity === null) {
      setGlassManualError('Enter a whole number from 0 to 2147483647 for the additional quantity.')
      return
    }
    const saved = glassManual[technicianId]?.[status] || 0
    if (quantity === saved) {
      setGlassDraft(prev => { const next = { ...prev }; delete next[key]; return next })
      setGlassManualError('')
      return
    }

    const date = selectedDate
    setGlassSaving(true)
    setGlassManualError('')
    try {
      const response = await fetch('/api/reports/efficiency/glass-manual', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ technicianId, date, status, quantity })
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not save Glass manual quantity.')
      if (selectedDateRef.current === date) {
        setGlassManual(prev => ({ ...prev, [technicianId]: { ...prev[technicianId], [status]: quantity } }))
        setGlassDraft(prev => { const next = { ...prev }; delete next[key]; return next })
      }
    } catch (error) {
      setGlassManualError(`Could not save manual quantity for ${date}: ${error instanceof Error ? error.message : 'Request failed'}`)
    } finally {
      setGlassSaving(false)
    }
  }

  function changeReportDate(date: string) {
    if (glassSaving || date === selectedDate) return
    if (Object.keys(glassDraft).length > 0 && !window.confirm('Discard unsaved Glass manual quantities and change the date?')) return
    selectedDateRef.current = date
    setSelectedDate(date)
  }

  async function saveManual(techId: string) {
    if (techId === NO_TECH || manualSetupMsg) return
    const saved = manualToText(efficiencyRecs[techId])
    const raw = effDraft[techId] ?? saved
    const parsed = parseManual(raw)

    const clearDraft = () =>
      setEffDraft(prev => { const n = { ...prev }; delete n[techId]; return n })

    if (!parsed.valid) {
      alert('Type a number like 50 or 50%, or the word Absent.')
      return
    }
    if (raw.trim() === saved) { clearDraft(); return }

    if (parsed.empty) {
      const { error } = await supabase
        .from('daily_efficiency')
        .delete()
        .eq('technician_id', techId)
        .eq('work_date', selectedDate)
      if (error) { alert('Error saving efficiency: ' + error.message); return }
      setEfficiencyRecs(prev => { const n = { ...prev }; delete n[techId]; return n })
    } else {
      const record = {
        technician_id: techId,
        work_date: selectedDate,
        manual_pct: parsed.pct,
        is_absent: parsed.absent,
        updated_at: new Date().toISOString()
      }
      const { error } = await supabase
        .from('daily_efficiency')
        .upsert(record, { onConflict: 'technician_id,work_date' })
      if (error) { alert('Error saving efficiency: ' + error.message); return }
      setEfficiencyRecs(prev => ({ ...prev, [techId]: record }))
    }
    clearDraft()
  }

  function exportToExcel() {
    if (otherWorkLoading || otherWorkError) return
    const names = pivot.cols.map(c => c.name)
    const aoa: (string | number)[][] = []
    aoa.push([`Daily Work Efficiency - ${selectedDate}`])
    aoa.push(['Job work', ...names, 'Grand Total'])
    pivot.rows.forEach(r => {
      aoa.push([r.label, ...pivot.cols.map(c => r.perTech.get(c.id) || ''), r.total])
    })
    aoa.push(['Grand Total of repaired qty', ...pivot.cols.map(c => pivot.outputByTech.get(c.id) || 0), pivot.totalOutput])
    aoa.push(['Pending', ...pivot.cols.map(c => pivot.pendingByTech.get(c.id) || 0), pivot.totalPending])
    aoa.push(['Rejected (not counted)', ...pivot.cols.map(c => pivot.rejectedByTech.get(c.id) || 0), pivot.totalRejected])
    aoa.push(['Other work', ...pivot.cols.map(c => otherWork[c.id] || ''), ''])
    aoa.push(['Efficiency', ...pivot.cols.map(c => {
      const rec = efficiencyRecs[c.id]
      if (rec) return manualToText(rec)
      const auto = pivot.autoPct(c.id)
      return auto === null ? '' : `${auto}% (auto)`
    }), ''])

    const ws = XLSX.utils.aoa_to_sheet(aoa)
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, `Efficiency_${selectedDate}`)
    XLSX.writeFile(wb, `Daily_Work_Efficiency_${selectedDate}.xlsx`)
  }

  function exportToPdf() {
    if (otherWorkLoading || otherWorkError) return
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' })
    const names = pivot.cols.map(c => c.name)
    const pageContentWidth = doc.internal.pageSize.getWidth() - 28
    const labelWidth = 58
    const totalWidth = 22
    const technicianWidth = Math.max(20, (pageContentWidth - labelWidth - totalWidth) / Math.max(names.length, 1))
    const columnStyles: Record<number, { cellWidth: number; halign: 'left' | 'center' }> = {
      0: { cellWidth: labelWidth, halign: 'left' },
      [names.length + 1]: { cellWidth: totalWidth, halign: 'center' },
    }
    names.forEach((_, index) => {
      columnStyles[index + 1] = { cellWidth: technicianWidth, halign: 'center' }
    })
    const tableWidth = labelWidth + totalWidth + technicianWidth * names.length
    const rows: (string | number)[][] = pivot.rows.map(row => [
      row.label,
      ...pivot.cols.map(c => row.perTech.get(c.id) || ''),
      row.total,
    ])

    rows.push(
      ['Grand Total of repaired qty', ...pivot.cols.map(c => pivot.outputByTech.get(c.id) || 0), pivot.totalOutput],
      ['Pending', ...pivot.cols.map(c => pivot.pendingByTech.get(c.id) || 0), pivot.totalPending],
      ['Rejected (not counted)', ...pivot.cols.map(c => pivot.rejectedByTech.get(c.id) || 0), pivot.totalRejected],
      ['Other work', ...pivot.cols.map(c => otherWork[c.id] || ''), ''],
      ['Auto efficiency', ...pivot.cols.map(c => {
        const auto = pivot.autoPct(c.id)
        const missing = pivot.uncoveredByTech.get(c.id) || 0
        return auto === null ? (missing ? `${missing} pcs no target` : '') : `${auto}%${missing ? ` (${missing} no target)` : ''}`
      }), ''],
      ['Efficiency', ...pivot.cols.map(c => {
        const rec = efficiencyRecs[c.id]
        if (rec) return manualToText(rec)
        const auto = pivot.autoPct(c.id)
        return auto === null ? '' : `${auto}% (auto)`
      }), '']
    )

    doc.setFontSize(16)
    doc.text('Daily Work Efficiency', 14, 14)
    doc.setFontSize(10)
    doc.text(`Date: ${selectedDate} (Dubai time)`, 14, 21)
    autoTable(doc, {
      startY: 27,
      head: [['Job work', ...names, 'Grand Total']],
      body: rows,
      styles: { fontSize: 8, cellPadding: 2, overflow: 'linebreak', valign: 'middle' },
      headStyles: { fillColor: [15, 23, 42], halign: 'center', valign: 'middle' },
      columnStyles,
      tableWidth,
      horizontalPageBreak: tableWidth > pageContentWidth,
      horizontalPageBreakRepeat: tableWidth > pageContentWidth ? [0] : undefined,
      horizontalPageBreakBehaviour: 'afterAllRows',
      didParseCell: (cell: CellHookData) => {
        if (cell.section !== 'body') return
        const summaryStart = pivot.rows.length
        if (cell.row.index >= summaryStart) {
          cell.cell.styles.fillColor = [241, 245, 249]
          cell.cell.styles.fontStyle = cell.row.index === summaryStart || cell.row.index === summaryStart + 1
            ? 'bold'
            : 'normal'
        }
        cell.cell.styles.halign = cell.column.index === 0 ? 'left' : 'center'
      },
      margin: { left: 14, right: 14, bottom: 12 },
    })

    doc.save(`Daily_Work_Efficiency_${selectedDate}.pdf`)
  }

  if (initialLoading) {
    return <div className="max-w-7xl mx-auto p-6 text-center text-sm text-gray-500">Loading Daily Work Efficiency...</div>
  }

  const colCount = pivot.cols.length

  return (
    <div className="max-w-7xl mx-auto space-y-6 p-6">
      <div className="bg-white p-6 rounded-lg shadow-sm border flex flex-wrap justify-between items-center gap-4">
        <div>
          <h2 className="text-xl font-bold text-gray-900">Daily Work Efficiency</h2>
          <p className="text-xs text-gray-500 mt-1">
            Output per job and technician for the day (items received that day), pending at the end of the day, and efficiency.
            {loading && <span className="ml-2 text-slate-500 font-semibold animate-pulse">· Updating…</span>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={teamTab === 'glass' ? exportGlassToExcel : exportToExcel}
            disabled={teamTab === 'repair' ? colCount === 0 || otherWorkLoading || !!otherWorkError : !glassManualReady || loading || glassSaving || Object.keys(glassDraft).length > 0}
            className="px-3 py-2 text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg shadow cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Export Excel
          </button>
          {teamTab === 'repair' && (
            <button
              onClick={exportToPdf}
              disabled={colCount === 0 || loading || otherWorkLoading || !!otherWorkError}
              className="px-3 py-2 text-xs font-bold bg-rose-600 hover:bg-rose-700 text-white rounded-lg shadow cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Export PDF
            </button>
          )}
          <div className="flex items-center gap-2 border-l pl-3">
            <label className="text-xs font-bold text-gray-700">Date:</label>
            <button
              onClick={() => changeReportDate(shiftDateStr(selectedDate, -1))}
              disabled={glassSaving}
              className="px-2 py-2 text-xs border rounded-lg font-bold text-gray-600 hover:bg-gray-100 cursor-pointer"
              title="Previous day"
            >
              ←
            </button>
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => e.target.value && changeReportDate(e.target.value)}
              disabled={glassSaving}
              className="px-3 py-2 text-xs border rounded-lg font-mono font-semibold focus:outline-none focus:ring-2 focus:ring-slate-900"
            />
            <button
              onClick={() => changeReportDate(shiftDateStr(selectedDate, 1))}
              disabled={glassSaving}
              className="px-2 py-2 text-xs border rounded-lg font-bold text-gray-600 hover:bg-gray-100 cursor-pointer"
              title="Next day"
            >
              →
            </button>
          </div>
        </div>
      </div>

      {errorMsg && <div className="p-4 bg-red-50 text-red-700 rounded-lg border text-sm">Database Error: {errorMsg}</div>}
      {manualSetupMsg && <div className="p-4 bg-amber-50 text-amber-800 rounded-lg border border-amber-200 text-xs">{manualSetupMsg}</div>}
      {teamTab === 'repair' && otherWorkError && <div role="alert" className="p-4 bg-red-50 text-red-700 rounded-lg border text-sm">Could not load Other work: {otherWorkError}</div>}

      <div className="flex gap-2">
        <button onClick={() => setTeamTab('repair')} className={`px-4 py-2 rounded-lg text-sm font-bold ${teamTab === 'repair' ? 'bg-slate-900 text-white' : 'border bg-white'}`}>Repair Team</button>
        <button onClick={() => setTeamTab('glass')} className={`px-4 py-2 rounded-lg text-sm font-bold ${teamTab === 'glass' ? 'bg-slate-900 text-white' : 'border bg-white'}`}>Glass Team</button>
      </div>

      {teamTab === 'repair' && (
      <div className="bg-white rounded-lg shadow-sm border overflow-hidden">
        {colCount === 0 ? (
          <p className="p-6 text-center text-sm text-gray-500">No repair activity recorded for {selectedDate}.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-900 text-white font-bold">
                <tr>
                  <th className="p-3 sticky left-0 bg-slate-900 z-10 min-w-[260px]">Job work</th>
                  {pivot.cols.map(c => (
                    <th key={c.id} className="p-3 text-center whitespace-nowrap">{c.name}</th>
                  ))}
                  <th className="p-3 text-center whitespace-nowrap">Grand Total</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {pivot.rows.length === 0 ? (
                  <tr>
                    <td colSpan={colCount + 2} className="p-4 text-center text-gray-500">No items were received on this day.</td>
                  </tr>
                ) : pivot.rows.map(r => (
                  <tr key={r.label} className="hover:bg-slate-50">
                    <td className="p-3 sticky left-0 bg-white font-medium text-slate-900 min-w-[260px]">{r.label}</td>
                    {pivot.cols.map(c => (
                      <td key={c.id} className="p-3 text-center font-mono text-slate-700">{r.perTech.get(c.id) || ''}</td>
                    ))}
                    <td className="p-3 text-center font-mono font-bold text-slate-900">{r.total}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="bg-emerald-50 font-bold border-t-2 border-slate-300">
                  <td className="p-3 sticky left-0 bg-emerald-50 text-slate-900">Grand Total of repaired qty</td>
                  {pivot.cols.map(c => (
                    <td key={c.id} className="p-3 text-center font-mono text-emerald-800">{pivot.outputByTech.get(c.id) || 0}</td>
                  ))}
                  <td className="p-3 text-center font-mono text-emerald-800">{pivot.totalOutput}</td>
                </tr>
                <tr className="bg-amber-50 font-bold">
                  <td className="p-3 sticky left-0 bg-amber-50 text-slate-900">Pending</td>
                  {pivot.cols.map(c => (
                    <td key={c.id} className="p-3 text-center font-mono text-amber-800">{pivot.pendingByTech.get(c.id) || 0}</td>
                  ))}
                  <td className="p-3 text-center font-mono text-amber-800">{pivot.totalPending}</td>
                </tr>
                <tr className="bg-white font-semibold">
                  <td className="p-3 sticky left-0 bg-white text-slate-600">Rejected (not counted above)</td>
                  {pivot.cols.map(c => (
                    <td key={c.id} className="p-3 text-center font-mono text-rose-700">{pivot.rejectedByTech.get(c.id) || ''}</td>
                  ))}
                  <td className="p-3 text-center font-mono text-rose-700">{pivot.totalRejected || ''}</td>
                </tr>
                <tr className="bg-white">
                  <td className="p-3 sticky left-0 bg-white text-slate-600 font-semibold">
                    Other work
                    <span className="block text-[10px] font-normal text-gray-400">typed in Repair Request Lists</span>
                    {otherWorkLoading && <span className="block text-[10px] font-normal text-gray-400">Refreshing…</span>}
                  </td>
                  {pivot.cols.map(c => (
                    <td key={c.id} className="p-3 text-center text-slate-700 whitespace-normal min-w-[120px]">{otherWork[c.id] || ''}</td>
                  ))}
                  <td className="p-3"></td>
                </tr>
                <tr className="bg-slate-50">
                  <td className="p-3 sticky left-0 bg-slate-50 text-slate-600 font-semibold">
                    Auto efficiency
                    <span className="block text-[10px] font-normal text-gray-400">from Daily Target</span>
                  </td>
                  {pivot.cols.map(c => {
                    const auto = pivot.autoPct(c.id)
                    const missing = pivot.uncoveredByTech.get(c.id) || 0
                    return (
                      <td key={c.id} className="p-3 text-center font-mono text-slate-500">
                        {auto === null ? '—' : `${auto}%`}
                        {missing > 0 && (
                          <span className="block text-[10px] text-gray-400 font-sans" title="Pieces with no Daily Target, not included in the auto %">
                            {missing} pcs no target
                          </span>
                        )}
                      </td>
                    )
                  })}
                  <td className="p-3"></td>
                </tr>
                <tr className="bg-yellow-50 border-t border-slate-200">
                  <td className="p-3 sticky left-0 bg-yellow-50 text-slate-900 font-bold">
                    Efficiency
                    <span className="block text-[10px] font-normal text-gray-500">type 50, 50% or Absent</span>
                  </td>
                  {pivot.cols.map(c => {
                    const auto = pivot.autoPct(c.id)
                    const savedText = manualToText(efficiencyRecs[c.id])
                    return (
                      <td key={c.id} className="p-2 text-center">
                        {c.id === NO_TECH ? null : (
                          <input
                            type="text"
                            value={effDraft[c.id] ?? savedText}
                            onChange={(e) => setEffDraft(prev => ({ ...prev, [c.id]: e.target.value }))}
                            onBlur={() => saveManual(c.id)}
                            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
                            disabled={!!manualSetupMsg || loading}
                            placeholder={auto === null ? '' : `${auto}% auto`}
                            className="w-20 px-2 py-1.5 text-xs text-center border rounded-md font-bold text-slate-900 placeholder:text-gray-300 placeholder:font-normal focus:outline-none focus:ring-2 focus:ring-slate-900 disabled:bg-gray-50"
                          />
                        )}
                      </td>
                    )
                  })}
                  <td className="p-3"></td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>
      )}

      {teamTab === 'glass' && (
        <div className="space-y-4">
        <p className="text-xs text-gray-600">Enter additional quantities below; they are added to scanned phones and saved when you leave the field. The IMEI list contains scanned phones only.</p>
        {glassManualError && <div role="alert" className="p-3 bg-red-50 text-red-700 rounded-lg border text-sm">{glassManualError}</div>}
        <div className="bg-white rounded-lg shadow-sm border overflow-x-auto">
          <table className="w-full text-left text-xs whitespace-nowrap">
            <thead className="bg-slate-900 text-white">
              <tr>
                <th className="p-3">Technician</th>
                {GLASS_STATUSES.map(status => <th key={status} className="p-3 text-center">{status}</th>)}
                <th className="p-3 text-center">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {glassRows.map(row => (
                <tr key={row.technician.id}>
                  <td className="p-3 font-semibold">{row.technician.name}</td>
                  {GLASS_STATUSES.map(status => (
                    <td key={status} className="p-3 text-center">
                      <div className="font-mono font-semibold">{glassManualReady ? row.counts[status] : row.scanned[status]}</div>
                      {isManualGlassStatus(status) && (
                        <div className="mt-1 space-y-1">
                          <div className="text-gray-500">Scanned: {row.scanned[status]} · Extra:</div>
                          <input
                            type="text"
                            inputMode="numeric"
                            aria-label={`Additional ${status} quantity for ${row.technician.name}`}
                            value={glassDraft[`${row.technician.id}|${status}`] ?? String(row.manual[status] || 0)}
                            onChange={event => {
                              const value = event.target.value
                              setGlassDraft(prev => ({ ...prev, [`${row.technician.id}|${status}`]: value }))
                            }}
                            onBlur={event => {
                              const key = `${row.technician.id}|${status}`
                              if (Object.hasOwn(glassDraft, key)) void saveGlassManual(row.technician.id, status, event.currentTarget.value)
                            }}
                            onKeyDown={event => {
                              if (event.key === 'Enter') event.currentTarget.blur()
                            }}
                            disabled={!glassManualReady || loading || glassSaving}
                            className="w-20 border rounded px-2 py-1 text-center font-mono disabled:bg-gray-100"
                          />
                        </div>
                      )}
                    </td>
                  ))}
                  <td className="p-3 text-center font-mono font-bold">{glassManualReady ? row.total : Object.values(row.scanned).reduce((sum: number, value) => sum + Number(value), 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="bg-white rounded-lg shadow-sm border overflow-hidden">
          <div className="p-4 border-b flex flex-wrap items-center gap-3">
            <h3 className="font-bold text-sm text-gray-900">Glass IMEI List</h3>
            <select value={glassListTechnician} onChange={e => setGlassListTechnician(e.target.value)} className="border rounded-lg px-2 py-1.5 text-xs">
              <option value="ALL">All Glass technicians</option>
              {glassTechnicians.map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <select value={glassListStatus} onChange={e => setGlassListStatus(e.target.value)} className="border rounded-lg px-2 py-1.5 text-xs">
              <option value="ALL">All statuses</option>
              {GLASS_STATUSES.map(status => <option key={status} value={status}>{status}</option>)}
            </select>
            <span className="text-xs text-gray-500 ml-auto">{glassListItems.length} IMEI(s)</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs whitespace-nowrap">
              <thead className="bg-slate-100 text-gray-700">
                <tr>
                  <th className="p-3">IMEI</th>
                  <th className="p-3">Model</th>
                  <th className="p-3">Technician</th>
                  <th className="p-3">Service</th>
                  <th className="p-3">Status</th>
                  <th className="p-3">Completed At</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {glassListItems.length === 0 ? (
                  <tr><td colSpan={6} className="p-6 text-center text-gray-500">No Glass IMEIs match these filters.</td></tr>
                ) : glassListItems.map((item: any) => (
                  <tr key={item.id}>
                    <td className="p-3 font-mono font-bold">{item.imei}</td>
                    <td className="p-3">{item.model || '—'}</td>
                    <td className="p-3">{technicians.find((t: any) => t.id === item.technician_id)?.name || '—'}</td>
                    <td className="p-3">{(item.service_ids || []).map((id: string) => glassServiceName.get(id)).filter(Boolean).join(', ') || '—'}</td>
                    <td className="p-3">{item.current_status}</td>
                    <td className="p-3">{item.received_at ? new Date(item.received_at).toLocaleString() : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        </div>
      )}

      <div className="text-[11px] text-gray-500 space-y-1 px-1">
        <p>Output = items received on this day (Dubai time), all statuses except Rejected. Pending = assigned and still not received at the end of the day.</p>
        <p>
          Auto efficiency = share of a full day's capacity used, from the Daily Target of each job and model
          (if a model has no target, the average of that job's targets is used). The faded text inside the Efficiency box shows the auto value as a hint;
          what you type there is the saved figure.
        </p>
      </div>
    </div>
  )
}