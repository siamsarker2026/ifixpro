'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import * as XLSX from 'xlsx'
import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'
import { supabase } from '@/lib/supabase'
import { fetchUserNames } from '@/lib/userNames'
import { code128Svg } from '@/lib/code128'
import { removeImeiFromBox } from '@/lib/boxItems'
import { playSuccess, playError } from '@/lib/sounds'

// ---------------------------------------------------------------------------
// Faulty Pockets
//   Create a pocket (e.g. "LCD broken"), print its barcode label on the label
//   printer (TSC or similar), scan the label, then scan IMEIs into it.
//   An IMEI lives in one pocket at a time; scanning it elsewhere moves it.
//   Tables: faulty_pockets, faulty_pocket_items, faulty_pocket_events
//   (docs/faulty-pockets.sql).
// ---------------------------------------------------------------------------

type Pocket = {
  id: string; code: string; name: string; note: string | null
  status: 'Open' | 'Closed'; created_by: string | null; created_at: string
}
type Item = {
  id: string; pocket_id: string; imei: string; model: string | null; color: string | null
  gb: string | null; in_master: boolean; added_by: string | null; added_at: string
}

type Dev = {
  model?: string | null; gb?: string | null; color?: string | null; grade?: string | null
  fail?: string | null; battery_health?: string | null; battery_pct?: number | null
}

async function lookupDevices(imeis: string[]): Promise<Record<string, Dev>> {
  const out: Record<string, Dev> = {}
  for (let i = 0; i < imeis.length; i += 2000) {
    const res = await fetch('/api/device/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imeis: imeis.slice(i, i + 2000) }),
    })
    if (!res.ok) throw new Error('Stock Master lookup failed')
    Object.assign(out, (await res.json()).devices || {})
  }
  return out
}

// Label sizes common on TSC / Zebra / Xprinter label printers (width x height mm)
const LABEL_SIZES: Record<string, { w: number; h: number; label: string }> = {
  '50x30': { w: 50, h: 30, label: '50 × 30 mm' },
  '60x40': { w: 60, h: 40, label: '60 × 40 mm' },
  '75x50': { w: 75, h: 50, label: '75 × 50 mm' },
  '100x50': { w: 100, h: 50, label: '100 × 50 mm' },
  '100x150': { w: 100, h: 150, label: '100 × 150 mm (4 × 6 in)' },
}
const LABEL_KEY = 'fp-label-size'
const POCKET_CODE = /^FP-\d+$/i
const IMEI = /^\d{15}$/

const fmt = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Dubai', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })

export default function FaultyPocketsPage() {
  const [pockets, setPockets] = useState<Pocket[]>([])
  const [items, setItems] = useState<Item[]>([])
  const [names, setNames] = useState<Map<string, string>>(new Map())
  // Live details from Stock Master (grade, fails, battery), by IMEI
  const [details, setDetails] = useState<Record<string, Dev>>({})
  const [loading, setLoading] = useState(true)
  const [setupNeeded, setSetupNeeded] = useState(false)
  const [msg, setMsg] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null)

  const [activeId, setActiveId] = useState<string | null>(null) // pocket being scanned into
  const [viewId, setViewId] = useState<string | null>(null)     // pocket shown in detail
  const [scan, setScan] = useState('')
  const [busy, setBusy] = useState(false)
  const [newName, setNewName] = useState('')
  const [newNote, setNewNote] = useState('')
  const [search, setSearch] = useState('')
  const [showClosed, setShowClosed] = useState(false)
  const [labelSize, setLabelSize] = useState('50x30')
  const scanRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    try { const s = localStorage.getItem(LABEL_KEY); if (s && LABEL_SIZES[s]) setLabelSize(s) } catch {}
  }, [])
  useEffect(() => {
    if (!msg) return
    if (msg.type === 'error') playError()
    else if (msg.type === 'success') playSuccess()
  }, [msg])

  const load = useCallback(async () => {
    const [p, i] = await Promise.all([
      supabase.from('faulty_pockets').select('*').order('created_at', { ascending: false }),
      supabase.from('faulty_pocket_items').select('*').order('added_at', { ascending: false }).limit(20000),
    ])
    if (p.error || i.error) {
      const m = (p.error || i.error)!.message
      if (/faulty_pocket/.test(m)) setSetupNeeded(true)
      else setMsg({ text: m, type: 'error' })
      setLoading(false)
      return
    }
    setSetupNeeded(false)
    setPockets(p.data as Pocket[])
    setItems(i.data as Item[])
    const ids = [...(p.data || []).map(r => r.created_by), ...(i.data || []).map(r => r.added_by)]
    fetchUserNames(ids).then(setNames).catch(() => {})
    lookupDevices((i.data || []).map(r => r.imei)).then(setDetails).catch(() => {})
    setLoading(false)
  }, [])

  useEffect(() => { load() }, [load])

  const byPocket = useMemo(() => {
    const m = new Map<string, Item[]>()
    items.forEach(it => { const a = m.get(it.pocket_id) || []; a.push(it); m.set(it.pocket_id, a) })
    return m
  }, [items])
  const pocketById = useMemo(() => new Map(pockets.map(p => [p.id, p])), [pockets])
  const active = activeId ? pocketById.get(activeId) || null : null
  const view = viewId ? pocketById.get(viewId) || null : null

  const visiblePockets = pockets.filter(p =>
    (showClosed || p.status === 'Open') &&
    (!search.trim() || `${p.code} ${p.name} ${p.note || ''}`.toLowerCase().includes(search.trim().toLowerCase()) ||
      (byPocket.get(p.id) || []).some(it => it.imei.includes(search.trim())))
  )

  const focusScan = () => setTimeout(() => scanRef.current?.focus(), 0)

  // ---------- create ----------
  async function createPocket(e: React.FormEvent) {
    e.preventDefault()
    const name = newName.trim()
    if (!name) return
    setBusy(true)
    const { data, error } = await supabase
      .from('faulty_pockets')
      .insert({ name, note: newNote.trim() || null })
      .select('*').single()
    setBusy(false)
    if (error || !data) { setMsg({ text: error?.message || 'Could not create the pocket.', type: 'error' }); return }
    setPockets(prev => [data as Pocket, ...prev])
    setNewName(''); setNewNote('')
    setActiveId(data.id); setViewId(data.id)
    setMsg({ text: `Pocket ${data.code} "${data.name}" created. Print its label, then scan IMEIs.`, type: 'success' })
    focusScan()
  }

  // ---------- scanning ----------
  async function handleScan(e: React.FormEvent) {
    e.preventDefault()
    const value = scan.trim().toUpperCase()
    setScan('')
    if (!value) return

    // 1) A pocket label: make it the active pocket
    if (POCKET_CODE.test(value)) {
      const p = pockets.find(x => x.code.toUpperCase() === value)
      if (!p) { setMsg({ text: `Pocket ${value} not found.`, type: 'error' }); return focusScan() }
      if (p.status === 'Closed') { setMsg({ text: `Pocket ${p.code} "${p.name}" is closed. Reopen it to add phones.`, type: 'error' }); return focusScan() }
      setActiveId(p.id); setViewId(p.id)
      setMsg({ text: `Now scanning into ${p.code} "${p.name}". Scan IMEIs.`, type: 'info' })
      return focusScan()
    }

    // 2) An IMEI: add to the active pocket
    if (!IMEI.test(value)) { setMsg({ text: `"${value}" is not a pocket barcode or a 15-digit IMEI.`, type: 'error' }); return focusScan() }
    if (!active) { setMsg({ text: 'Scan a pocket label first (or click a pocket\'s Scan button).', type: 'error' }); return focusScan() }
    if (active.status === 'Closed') { setMsg({ text: 'This pocket is closed.', type: 'error' }); return focusScan() }

    const existing = items.find(it => it.imei === value)
    if (existing?.pocket_id === active.id) { setMsg({ text: `${value} is already in ${active.code}.`, type: 'error' }); return focusScan() }

    setBusy(true)
    try {
      // Under repair (with a technician)? Blocked until it is received back.
      const { data: inRepair } = await supabase
        .from('repair_request_items')
        .select('id')
        .eq('imei', value)
        .eq('current_status', 'Assigned')
        .limit(1)
      if (inRepair && inRepair.length > 0) {
        setMsg({ text: `${value} is under repair. It can't be scanned until it is received back.`, type: 'error' })
        return
      }

      // In a box (open or closed)? Take it out of that box.
      let fromBox = ''
      const boxed = await removeImeiFromBox(value)
      if (boxed) fromBox = `, taken out of ${boxed.status === 'CLOSED' ? 'closed ' : ''}box ${boxed.box_number}${boxed.deleted ? ' (now empty, deleted)' : ''}`

      // Device details from Stock Master (faulty phones may not be there yet)
      let model: string | null = null, color: string | null = null, gb: string | null = null, inMaster = false
      try {
        const res = await fetch(`/api/device?imei=${value}`)
        if (res.ok) {
          const j = await res.json()
          if (j.success && j.device) { model = j.device.model ?? null; color = j.device.color ?? null; gb = j.device.gb ?? null; inMaster = true }
        }
      } catch {}

      let error
      if (existing) {
        ;({ error } = await supabase.from('faulty_pocket_items')
          .update({ pocket_id: active.id, added_at: new Date().toISOString(), model: model ?? existing.model, color: color ?? existing.color, gb: gb ?? existing.gb, in_master: inMaster })
          .eq('id', existing.id))
      } else {
        ;({ error } = await supabase.from('faulty_pocket_items')
          .insert({ pocket_id: active.id, imei: value, model, color, gb, in_master: inMaster }))
      }
      if (error) throw new Error(error.code === '23505' ? `${value} was just added somewhere else. Refresh and try again.` : error.message)

      await supabase.from('faulty_pocket_events').insert({
        imei: value, action: existing ? 'moved' : 'added', pocket_id: active.id, from_pocket: existing?.pocket_id ?? null,
      })
      const from = existing ? pocketById.get(existing.pocket_id) : null
      setMsg({
        text: `${value}${model ? ` (${model}${color ? ' ' + color : ''})` : ''} → ${active.code}` +
          (from ? `, moved from ${from.code} "${from.name}"` : '') + fromBox +
          (inMaster ? '' : ' · not found in Stock Master'),
        type: inMaster ? 'success' : 'info',
      })
      await load()
    } catch (err: unknown) {
      setMsg({ text: err instanceof Error ? err.message : 'Could not add the IMEI.', type: 'error' })
    } finally {
      setBusy(false)
      focusScan()
    }
  }

  async function removeItem(it: Item) {
    if (!confirm(`Take IMEI ${it.imei} out of this pocket?`)) return
    const { error } = await supabase.from('faulty_pocket_items').delete().eq('id', it.id)
    if (error) { setMsg({ text: error.message, type: 'error' }); return }
    await supabase.from('faulty_pocket_events').insert({ imei: it.imei, action: 'removed', from_pocket: it.pocket_id })
    setMsg({ text: `${it.imei} removed from the pocket.`, type: 'success' })
    await load()
  }

  async function setStatus(p: Pocket, status: 'Open' | 'Closed') {
    const { error } = await supabase.from('faulty_pockets')
      .update({ status, closed_at: status === 'Closed' ? new Date().toISOString() : null }).eq('id', p.id)
    if (error) { setMsg({ text: error.message, type: 'error' }); return }
    if (status === 'Closed' && activeId === p.id) setActiveId(null)
    setMsg({ text: `Pocket ${p.code} ${status === 'Closed' ? 'closed' : 'reopened'}.`, type: 'success' })
    await load()
  }

  async function renamePocket(p: Pocket) {
    const name = prompt('Pocket name', p.name)?.trim()
    if (!name || name === p.name) return
    const { error } = await supabase.from('faulty_pockets').update({ name }).eq('id', p.id)
    if (error) { setMsg({ text: error.message, type: 'error' }); return }
    await load()
  }

  async function deletePocket(p: Pocket) {
    const count = byPocket.get(p.id)?.length || 0
    if (count > 0) { setMsg({ text: `Pocket ${p.code} still has ${count} phone(s). Remove or move them first.`, type: 'error' }); return }
    if (!confirm(`Delete empty pocket ${p.code} "${p.name}"? This cannot be undone.`)) return
    const { error } = await supabase.from('faulty_pockets').delete().eq('id', p.id)
    if (error) { setMsg({ text: error.message, type: 'error' }); return }
    if (activeId === p.id) setActiveId(null)
    if (viewId === p.id) setViewId(null)
    await load()
  }

  // ---------- printing ----------
  // The label is printed from its own hidden frame, sized exactly to the label,
  // so the label printer gets one label and no page margins or extra pages.
  // Pick the TSC (or other label printer) in the print dialog; set its paper
  // size to the same label size once in the printer settings.
  function printLabel(p: Pocket) {
    const lbl = LABEL_SIZES[labelSize]
    const esc = (t: string) => t.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))
    const nameSize = Math.min(lbl.h * 0.16, lbl.w * 0.09)
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(p.code)}</title><style>
      @page { size: ${lbl.w}mm ${lbl.h}mm; margin: 0; }
      html, body { margin: 0; padding: 0; }
      .label { width: ${lbl.w}mm; height: ${lbl.h}mm; box-sizing: border-box; padding: 1.5mm 2.5mm;
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        font-family: Arial, Helvetica, sans-serif; color: #000; overflow: hidden; }
      .name { font-size: ${nameSize}mm; font-weight: 700; line-height: 1.05; text-align: center; width: 100%;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .bars { width: 100%; height: ${lbl.h * 0.45}mm; margin: 1mm 0; }
      .bars svg { width: 100%; height: 100%; display: block; }
      .code { font-size: ${Math.min(lbl.h * 0.11, 4)}mm; font-weight: 700; letter-spacing: 0.4mm; }
      .meta { font-size: 2.6mm; margin-top: 0.8mm; white-space: nowrap; overflow: hidden; max-width: 100%; }
    </style></head><body><div class="label">
      <div class="name">${esc(p.name)}</div>
      <div class="bars">${code128Svg(p.code)}</div>
      <div class="code">${esc(p.code)}</div>
      ${lbl.h >= 40 ? `<div class="meta">Faulty pocket · ${new Date(p.created_at).toLocaleDateString('en-GB')}${p.note ? ' · ' + esc(p.note) : ''}</div>` : ''}
    </div></body></html>`

    const frame = document.createElement('iframe')
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden'
    document.body.appendChild(frame)
    const doc = frame.contentDocument
    if (!doc || !frame.contentWindow) { frame.remove(); return }
    doc.open(); doc.write(html); doc.close()
    setTimeout(() => {
      frame.contentWindow?.focus()
      frame.contentWindow?.print()
      setTimeout(() => frame.remove(), 1000)
    }, 200)
  }

  const modelOf = (it: Item) => details[it.imei]?.model || it.model || 'Unknown model'
  // "128", "128GB", "128 gb" -> "128GB"
  const gbOf = (it: Item) => {
    const t = String(details[it.imei]?.gb || it.gb || '').trim().replace(/\s*gb$/i, '')
    return t ? `${t}GB` : '—'
  }
  const gradeOf = (it: Item) => details[it.imei]?.grade || '—'
  function batteryOf(imei: string): number | null {
    const d = details[imei]
    const v = d?.battery_pct ?? (d?.battery_health != null ? parseInt(String(d.battery_health), 10) : NaN)
    return Number.isFinite(v as number) ? Number(v) : null
  }

  // PDF: phones per Model x GB x Grade, with a subtotal per model
  function downloadPivotPdf(list: Pocket[]) {
    const phones = list.flatMap(p => byPocket.get(p.id) || [])
    if (!phones.length) { setMsg({ text: 'Nothing to put in the PDF.', type: 'error' }); return }
    const counts = new Map<string, Map<string, Map<string, number>>>()
    for (const it of phones) {
      const m = modelOf(it), g = gbOf(it), gr = gradeOf(it)
      const byGb = counts.get(m) || new Map<string, Map<string, number>>()
      const byGrade = byGb.get(g) || new Map<string, number>()
      byGrade.set(gr, (byGrade.get(gr) || 0) + 1)
      byGb.set(g, byGrade); counts.set(m, byGb)
    }
    const num = (s: string) => parseInt(s, 10) || 0
    const body: (string | number | { content: string | number; styles: Record<string, unknown> })[][] = []
    const models = [...counts.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    for (const m of models) {
      const byGb = counts.get(m)!
      let sub = 0
      const gbs = [...byGb.keys()].sort((a, b) => num(a) - num(b))
      let first = true
      for (const g of gbs) {
        const grades = [...byGb.get(g)!].sort((a, b) => a[0].localeCompare(b[0]))
        for (const [gr, n] of grades) {
          body.push([first ? m : '', g, gr, n]); first = false; sub += n
        }
      }
      body.push([{ content: `${m} total`, styles: { fontStyle: 'bold', fillColor: [241, 245, 249] } }, { content: '', styles: { fillColor: [241, 245, 249] } }, { content: '', styles: { fillColor: [241, 245, 249] } }, { content: sub, styles: { fontStyle: 'bold', fillColor: [241, 245, 249] } }])
    }

    const doc = new jsPDF({ unit: 'mm', format: 'a4' })
    const title = list.length === 1 ? `Faulty pocket ${list[0].code} - ${list[0].name}` : `Faulty pockets (${list.length})`
    doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.text(title, 14, 16)
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9)
    doc.text(`Phones: ${phones.length}   ·   Printed ${new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dubai' })}`, 14, 22)
    if (list.length > 1) {
      const names = list.map(p => `${p.code} ${p.name} (${byPocket.get(p.id)?.length || 0})`).join(', ')
      doc.text(doc.splitTextToSize(`Pockets: ${names}`, 182), 14, 27)
    }
    autoTable(doc, {
      startY: list.length > 1 ? 34 : 27,
      head: [['Model', 'GB', 'Grade', 'Qty']],
      body: body as never,
      foot: [['Total', '', '', { content: String(phones.length), styles: { halign: 'right' } }]] as never,
      theme: 'grid',
      styles: { fontSize: 9, cellPadding: 1.8 },
      headStyles: { fillColor: [15, 23, 42] },
      footStyles: { fillColor: [15, 23, 42], fontStyle: 'bold' },
      columnStyles: { 0: { cellWidth: 70 }, 1: { cellWidth: 30 }, 2: { cellWidth: 50 }, 3: { cellWidth: 31, halign: 'right' } },
    })
    const pages = doc.getNumberOfPages()
    for (let i = 1; i <= pages; i++) { doc.setPage(i); doc.setFontSize(8); doc.text(`Page ${i} of ${pages}`, 196, 290, { align: 'right' }) }
    doc.save(list.length === 1 ? `Pocket_${list[0].code}_summary.pdf` : 'Faulty_pockets_summary.pdf')
  }

  function exportExcel(list: Pocket[]) {
    const rows = list.flatMap(p => (byPocket.get(p.id) || []).map(it => ({
      Pocket: p.code, 'Pocket name': p.name, IMEI: it.imei, Model: modelOf(it), GB: gbOf(it), Colour: details[it.imei]?.color || it.color || '',
      Grade: details[it.imei]?.grade || '', Fails: details[it.imei]?.fail || '', 'Battery %': batteryOf(it.imei) ?? '',
      'In Stock Master': it.in_master ? 'Yes' : 'No', 'Added at': fmt(it.added_at), 'Added by': names.get(it.added_by || '') || '',
    })))
    if (!rows.length) { setMsg({ text: 'Nothing to export.', type: 'error' }); return }
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Faulty pockets')
    XLSX.writeFile(wb, list.length === 1 ? `Pocket_${list[0].code}.xlsx` : 'Faulty_pockets.xlsx')
  }

  // Model breakdown for a pocket
  const summary = (list: Item[]) => {
    const m = new Map<string, number>()
    list.forEach(it => { const key = modelOf(it); m.set(key, (m.get(key) || 0) + 1) })
    return [...m].sort((a, b) => b[1] - a[1])
  }

  const totalPhones = pockets.filter(p => p.status === 'Open').reduce((a, p) => a + (byPocket.get(p.id)?.length || 0), 0)

  if (loading) return <div className="p-8 text-sm text-gray-500">Loading pockets...</div>

  return (
    <>
      <div className="p-6 max-w-7xl mx-auto space-y-5 print:hidden">
        <div className="bg-white p-6 rounded-lg shadow-sm border flex flex-wrap justify-between items-start gap-4">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">🧰 Faulty Pockets</h1>
            <p className="text-sm text-gray-500 mt-1">
              Create a pocket, print its barcode label, scan the label, then scan the faulty phones&apos; IMEIs into it.
            </p>
          </div>
          <div className="flex gap-2 items-center flex-wrap">
            <label className="text-xs text-gray-600">Label size</label>
            <select
              value={labelSize}
              onChange={e => { setLabelSize(e.target.value); try { localStorage.setItem(LABEL_KEY, e.target.value) } catch {} }}
              className="border rounded-lg px-2 py-1.5 text-sm bg-white"
            >
              {Object.entries(LABEL_SIZES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
            </select>
            <Link href="/dashboard/box-builder" className="px-3 py-1.5 border rounded-lg text-xs font-bold hover:bg-gray-50">← Box Builder</Link>
          </div>
        </div>

        {setupNeeded ? (
          <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-900">
            Faulty Pockets isn&apos;t set up yet. Run <code>docs/faulty-pockets.sql</code> once in the main Supabase project&apos;s SQL Editor, then reload.
          </div>
        ) : (
          <>
            {/* Scan bar */}
            <form onSubmit={handleScan} className={`p-4 rounded-lg border-2 ${active ? 'border-blue-500 bg-blue-50' : 'border-dashed border-gray-300 bg-white'}`}>
              <div className="flex flex-wrap items-center gap-3">
                <div className="text-sm min-w-[220px]">
                  {active ? (
                    <>Scanning into <b className="font-mono">{active.code}</b> <b>&quot;{active.name}&quot;</b> · {byPocket.get(active.id)?.length || 0} phones
                      <button type="button" onClick={() => setActiveId(null)} className="ml-2 text-xs text-blue-700 underline">stop</button></>
                  ) : (
                    <span className="text-gray-600">Scan a <b>pocket label</b> to start</span>
                  )}
                </div>
                <input
                  ref={scanRef}
                  autoFocus
                  value={scan}
                  onChange={e => setScan(e.target.value)}
                  disabled={busy}
                  placeholder={active ? 'Scan IMEI (or another pocket label)…' : 'Scan pocket label (FP-…)…'}
                  className="flex-1 min-w-[260px] border border-gray-300 rounded-lg px-3 py-2.5 text-base font-mono outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                />
              </div>
              {msg && (
                <p className={`mt-3 text-sm font-medium ${msg.type === 'error' ? 'text-red-700' : msg.type === 'success' ? 'text-emerald-700' : 'text-blue-800'}`}>{msg.text}</p>
              )}
            </form>

            <div className="grid grid-cols-1 lg:grid-cols-5 gap-5">
              {/* Pocket list */}
              <div className="lg:col-span-2 space-y-4">
                <form onSubmit={createPocket} className="bg-white p-4 rounded-lg shadow-sm border space-y-2">
                  <p className="text-sm font-semibold text-gray-800">New pocket</p>
                  <input value={newName} onChange={e => setNewName(e.target.value)} placeholder="Fault, e.g. LCD broken" className="w-full border rounded-lg px-3 py-2 text-sm" />
                  <input value={newNote} onChange={e => setNewNote(e.target.value)} placeholder="Note (optional), e.g. shelf B2" className="w-full border rounded-lg px-3 py-2 text-sm" />
                  <button disabled={busy || !newName.trim()} className="w-full bg-slate-900 text-white py-2 rounded-lg text-sm font-semibold disabled:opacity-40">+ Create pocket</button>
                </form>

                <div className="bg-white rounded-lg shadow-sm border">
                  <div className="p-3 border-b flex items-center gap-2 flex-wrap">
                    <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Find pocket or IMEI…" className="flex-1 min-w-[140px] border rounded-lg px-2.5 py-1.5 text-sm" />
                    <label className="text-xs text-gray-600 flex items-center gap-1">
                      <input type="checkbox" checked={showClosed} onChange={e => setShowClosed(e.target.checked)} /> closed
                    </label>
                    <button onClick={() => downloadPivotPdf(visiblePockets)} className="text-xs font-bold px-2.5 py-1.5 bg-red-600 text-white rounded" title="Model × GB × Grade summary of the pockets listed">PDF</button>
                    <button onClick={() => exportExcel(visiblePockets)} className="text-xs font-bold px-2.5 py-1.5 bg-green-600 text-white rounded">Excel</button>
                  </div>
                  <p className="px-3 py-2 text-xs text-gray-500 border-b">{pockets.filter(p => p.status === 'Open').length} open pockets · {totalPhones} phones</p>
                  {visiblePockets.length === 0 ? (
                    <p className="p-4 text-sm text-gray-400">No pockets yet.</p>
                  ) : (
                    <ul className="divide-y max-h-[60vh] overflow-y-auto">
                      {visiblePockets.map(p => {
                        const list = byPocket.get(p.id) || []
                        return (
                          <li
                            key={p.id}
                            onClick={() => setViewId(p.id)}
                            className={`p-3 cursor-pointer hover:bg-gray-50 ${viewId === p.id ? 'bg-slate-50' : ''} ${activeId === p.id ? 'border-l-4 border-blue-500' : ''}`}
                          >
                            <div className="flex justify-between items-center gap-2">
                              <div className="min-w-0">
                                <p className="font-semibold text-gray-900 truncate">{p.name}</p>
                                <p className="text-xs text-gray-500 font-mono">{p.code}{p.status === 'Closed' && <span className="ml-1 font-sans text-gray-400">· closed</span>}</p>
                              </div>
                              <span className="text-lg font-bold text-gray-900">{list.length}</span>
                            </div>
                            {list.length > 0 && (
                              <p className="text-[11px] text-gray-500 mt-1 truncate">{summary(list).slice(0, 3).map(([m, n]) => `${m} ${n}`).join(' · ')}</p>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              </div>

              {/* Pocket detail */}
              <div className="lg:col-span-3">
                {!view ? (
                  <div className="bg-white rounded-lg shadow-sm border p-8 text-center text-sm text-gray-400">Choose a pocket to see its phones.</div>
                ) : (
                  <div className="bg-white rounded-lg shadow-sm border">
                    <div className="p-4 border-b flex flex-wrap justify-between items-start gap-3">
                      <div>
                        <p className="text-xs font-mono text-gray-500">{view.code}</p>
                        <h2 className="text-xl font-bold text-gray-900">{view.name}</h2>
                        <p className="text-xs text-gray-500 mt-0.5">
                          {view.note ? `${view.note} · ` : ''}created {fmt(view.created_at)}{names.get(view.created_by || '') ? ` by ${names.get(view.created_by || '')}` : ''}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {view.status === 'Open' && (
                          <button onClick={() => { setActiveId(view.id); setMsg({ text: `Now scanning into ${view.code} "${view.name}".`, type: 'info' }); focusScan() }} className="px-3 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-bold">Scan into it</button>
                        )}
                        <button onClick={() => printLabel(view)} className="px-3 py-1.5 bg-slate-900 text-white rounded-lg text-xs font-bold">🖨 Print label</button>
                        <button onClick={() => downloadPivotPdf([view])} className="px-3 py-1.5 bg-red-600 text-white rounded-lg text-xs font-bold">PDF summary</button>
                        <button onClick={() => exportExcel([view])} className="px-3 py-1.5 border rounded-lg text-xs font-bold">Excel</button>
                        <button onClick={() => renamePocket(view)} className="px-3 py-1.5 border rounded-lg text-xs font-bold">Rename</button>
                        <button onClick={() => setStatus(view, view.status === 'Open' ? 'Closed' : 'Open')} className="px-3 py-1.5 border rounded-lg text-xs font-bold">{view.status === 'Open' ? 'Close' : 'Reopen'}</button>
                        <button onClick={() => deletePocket(view)} className="px-3 py-1.5 border border-red-300 text-red-600 rounded-lg text-xs font-bold">Delete</button>
                      </div>
                    </div>

                    {(() => {
                      const list = byPocket.get(view.id) || []
                      if (list.length === 0) return <p className="p-6 text-sm text-gray-400">Empty. Scan its label, then scan IMEIs.</p>
                      return (
                        <>
                          <div className="px-4 py-3 border-b flex flex-wrap gap-2">
                            {summary(list).map(([m, n]) => (
                              <span key={m} className="px-2.5 py-1 bg-slate-100 rounded-full text-xs font-semibold text-slate-700">{m}: {n}</span>
                            ))}
                            <span className="px-2.5 py-1 bg-slate-900 rounded-full text-xs font-semibold text-white">Total: {list.length}</span>
                          </div>
                          <div className="overflow-x-auto max-h-[55vh]">
                            <table className="w-full text-sm">
                              <thead className="bg-gray-50 text-xs text-gray-500 uppercase sticky top-0">
                                <tr>{['IMEI', 'Model', 'GB', 'Colour', 'Grade', 'Fails', 'Battery', 'Added', 'By', ''].map(h => <th key={h} className="px-3 py-2 text-left">{h}</th>)}</tr>
                              </thead>
                              <tbody className="divide-y">
                                {list.map(it => (
                                  <tr key={it.id} className="hover:bg-gray-50">
                                    <td className="px-3 py-2 font-mono">{it.imei}{!it.in_master && <span className="ml-1 text-[10px] text-amber-600" title="Not found in Stock Master">●</span>}</td>
                                    <td className="px-3 py-2">{details[it.imei]?.model || it.model || '—'}</td>
                                    <td className="px-3 py-2">{details[it.imei]?.gb || it.gb || '—'}</td>
                                    <td className="px-3 py-2">{details[it.imei]?.color || it.color || '—'}</td>
                                    <td className="px-3 py-2 font-semibold">{details[it.imei]?.grade || '—'}</td>
                                    <td className="px-3 py-2 text-red-600 text-xs max-w-[180px] truncate" title={details[it.imei]?.fail || ''}>{details[it.imei]?.fail || '—'}</td>
                                    <td className={`px-3 py-2 ${batteryOf(it.imei) !== null && batteryOf(it.imei)! < 80 ? 'text-red-600 font-semibold' : ''}`}>{batteryOf(it.imei) !== null ? `${batteryOf(it.imei)}%` : '—'}</td>
                                    <td className="px-3 py-2 whitespace-nowrap text-gray-600">{fmt(it.added_at)}</td>
                                    <td className="px-3 py-2 text-gray-600">{names.get(it.added_by || '') || '—'}</td>
                                    <td className="px-3 py-2 text-right">
                                      <button onClick={() => removeItem(it)} className="text-xs text-red-600 hover:underline">Remove</button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </>
                      )
                    })()}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </>
  )
}
