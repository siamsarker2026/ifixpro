'use client'

import { useState, useEffect, useMemo, useCallback } from 'react'
import { supabase } from '@/lib/supabase'
import { playSuccess, playError } from '@/lib/sounds'
import * as XLSX from 'xlsx'

// ---------------------------------------------------------------------------
// Parts Inventory
//   Stock     - model x part grid (like the Google Sheet). Click a cell to
//               deduct, correct the count, set the minimum or return to supplier.
//   Purchases - the ONLY place stock is added. Cost / supplier / invoice optional.
//   Returns   - parts sent back to a supplier or shop for quality reasons.
//   Reorder   - cells below the minimum you set, with the last supplier / cost.
// All stock changes go through database functions (see parts-inventory-setup.sql)
// so every change is logged and stock can never go below zero.
// ---------------------------------------------------------------------------

type Tab = 'stock' | 'purchases' | 'returns' | 'reorder'

interface Model { id: string; name: string; sort_order: number }
interface PartType { id: string; name: string; category: string; sort_order: number; has_colours?: boolean }
interface Supplier { id: string; name: string }
interface StockCell { qty: number; min: number }
interface PurchaseMovement {
  id: string
  movement_date: string
  model_id: string
  type_id: string
  qty_change: number
  unit_cost: number | null
  supplier_id: string | null
  reference: string | null
  note: string | null
  performed_by: string | null
  created_at: string
  colour?: string | null
}

const PAGE_CHUNK = 1000

// Asia/Dubai is a fixed UTC+4 offset (no DST).
function dubaiToday() {
  return new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString().split('T')[0]
}

const k = (m: string, t: string) => `${m}|${t}`

// Colour split for parts that come in colours (Charging Port, Back Glass,
// Housing...). Key '' is "No colour": the part of the total not yet given a
// colour, so stock from before colours existed still adds up.
type ColourMap = Map<string, StockCell>
const NO_COLOUR = ''
const colourLabel = (c: string) => c || 'No colour'

// Parts model names that Stock Master spells differently
const MODEL_ALIASES: Record<string, string[]> = {
  'iphone se 2nd gen': ['iphone se (2020)', 'iphone se 2020', 'iphone se (2nd generation)'],
  'iphone se 3rd gen': ['iphone se (2022)', 'iphone se 2022', 'iphone se (3rd generation)'],
}

// Split of one cell: each colour's stock, plus "No colour" = total - colours
function colourSplit(total: number, cols: ColourMap | undefined): { colour: string; qty: number; min: number }[] {
  const rows = [...(cols || new Map())].map(([colour, c]) => ({ colour, qty: c.qty, min: c.min }))
  const coloured = rows.reduce((a, r) => a + r.qty, 0)
  const rest = total - coloured
  rows.sort((a, b) => b.qty - a.qty || a.colour.localeCompare(b.colour))
  if (rest !== 0 || rows.length === 0) rows.push({ colour: NO_COLOUR, qty: rest, min: 0 })
  return rows
}

export default function PartsInventoryPage() {
  const [tab, setTab] = useState<Tab>('stock')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [msg, setMsg] = useState<{ text: string; type: 'success' | 'error' } | null>(null)

  const [models, setModels] = useState<Model[]>([])
  const [types, setTypes] = useState<PartType[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [stock, setStock] = useState<Map<string, StockCell>>(new Map())
  const [userNames, setUserNames] = useState<Map<string, string>>(new Map())
  const [colourStock, setColourStock] = useState<Map<string, ColourMap>>(new Map())
  const [colourReady, setColourReady] = useState(false) // parts-colours.sql has been run
  const [modelColours, setModelColours] = useState<Record<string, string[]>>({})

  const [purchases, setPurchases] = useState<any[]>([])
  const [returns, setReturns] = useState<any[]>([])
  const [purchaseExportFrom, setPurchaseExportFrom] = useState(dubaiToday())
  const [purchaseExportTo, setPurchaseExportTo] = useState(dubaiToday())
  const [purchaseExporting, setPurchaseExporting] = useState(false)
  const [purchaseExportProgress, setPurchaseExportProgress] = useState(0)
  const [purchaseExportError, setPurchaseExportError] = useState('')

  // Stock tab
  const [search, setSearch] = useState('')
  const [catFilter, setCatFilter] = useState('All')
  const [selected, setSelected] = useState<{ modelId: string; typeId: string } | null>(null)
  const [showAdd, setShowAdd] = useState<'model' | 'type' | 'rename' | null>(null)
  const [addName, setAddName] = useState('')
  const [addCategory, setAddCategory] = useState('')
  // Rename a part type ("t|<id>")
  const [renameTarget, setRenameTarget] = useState('')
  const [renameName, setRenameName] = useState('')
  const [renameCategory, setRenameCategory] = useState('')
  const [renameColours, setRenameColours] = useState(false)
  const [addColours, setAddColours] = useState(false)

  // Purchase form
  const [pModel, setPModel] = useState('')
  const [pType, setPType] = useState('')
  const [purchaseModelSearch, setPurchaseModelSearch] = useState('')
  const [purchasePartSearch, setPurchasePartSearch] = useState('')
  const [purchaseDropdownOpen, setPurchaseDropdownOpen] = useState<'model' | 'part' | null>(null)
  const [pQty, setPQty] = useState('')
  const [pCost, setPCost] = useState('')
  const [pSupplier, setPSupplier] = useState('')
  const [pRef, setPRef] = useState('')
  const [pDate, setPDate] = useState(dubaiToday())
  const [pNote, setPNote] = useState('')
  const [pColour, setPColour] = useState('')
  const [newSupplier, setNewSupplier] = useState('')
  const [busy, setBusy] = useState(false)

  // Returns filter
  const [returnFilter, setReturnFilter] = useState<'Pending' | 'All'>('Pending')

  // Sounds follow the status message, same as the other pages
  useEffect(() => {
    if (!msg) return
    if (msg.type === 'error') playError()
    else playSuccess()
  }, [msg])

  const flash = (text: string, type: 'success' | 'error' = 'success') => setMsg({ text, type })

  // ---------- data loading ----------
  const loadAllStock = useCallback(async () => {
    // PostgREST returns at most 1000 rows per request, so read in chunks.
    const map = new Map<string, StockCell>()
    for (let from = 0; ; from += PAGE_CHUNK) {
      const { data, error } = await supabase
        .from('parts_stock')
        .select('model_id, type_id, qty, min_qty')
        .order('model_id')
        .order('type_id')
        .range(from, from + PAGE_CHUNK - 1)
      if (error) throw new Error(error.message)
      ;(data || []).forEach((r: any) => map.set(k(r.model_id, r.type_id), { qty: r.qty, min: r.min_qty }))
      if (!data || data.length < PAGE_CHUNK) break
    }
    setStock(map)
  }, [])

  // Missing table (SQL not run yet) just means colours are off
  const loadColourStock = useCallback(async () => {
    const map = new Map<string, ColourMap>()
    for (let from = 0; ; from += PAGE_CHUNK) {
      const { data, error } = await supabase
        .from('parts_stock_colour')
        .select('model_id, type_id, colour, qty, min_qty')
        .order('model_id').order('type_id').order('colour')
        .range(from, from + PAGE_CHUNK - 1)
      if (error) { setColourReady(false); return }
      ;(data || []).forEach((r: any) => {
        const key = k(r.model_id, r.type_id)
        const m = map.get(key) || new Map<string, StockCell>()
        if (r.qty > 0 || r.min_qty > 0) m.set(r.colour, { qty: r.qty, min: r.min_qty })
        map.set(key, m)
      })
      if (!data || data.length < PAGE_CHUNK) break
    }
    setColourStock(map)
    setColourReady(true)
  }, [])

  const loadSuppliers = useCallback(async () => {
    const { data } = await supabase.from('parts_suppliers').select('id, name').eq('is_active', true).order('name')
    setSuppliers(data || [])
  }, [])

  const loadPurchases = useCallback(async () => {
    const { data } = await supabase
      .from('parts_movements')
      .select('*')
      .eq('movement_type', 'purchase')
      .order('created_at', { ascending: false })
      .limit(1000)
    setPurchases(data || [])
  }, [])

  const loadReturns = useCallback(async () => {
    const { data } = await supabase
      .from('parts_returns')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(300)
    setReturns(data || [])
  }, [])

  useEffect(() => {
    async function init() {
      try {
        const [mRes, tRes] = await Promise.all([
          supabase.from('parts_models').select('id, name, sort_order').eq('is_active', true).order('sort_order').order('name'),
          supabase.from('parts_types').select('*').eq('is_active', true).order('sort_order').order('name'),
        ])
        if (mRes.error) throw new Error(mRes.error.message)
        if (tRes.error) throw new Error(tRes.error.message)
        setModels(mRes.data || [])
        setTypes(tRes.data || [])
        await Promise.all([loadAllStock(), loadColourStock(), loadSuppliers(), loadPurchases(), loadReturns()])
        fetch('/api/parts/colours').then(r => (r.ok ? r.json() : null)).then(j => j?.colours && setModelColours(j.colours)).catch(() => {})

        const { data: profiles } = await supabase.from('profiles').select('*')
        const names = new Map<string, string>()
        ;(profiles || []).forEach((p: any) => {
          const n = p.full_name || p.name || p.email
          if (p.id) names.set(p.id, n)
          if (p.uuid) names.set(p.uuid, n)
        })
        setUserNames(names)
      } catch (e: any) {
        setLoadError(e.message || 'Could not load parts inventory')
      }
      setLoading(false)
    }
    init()
  }, [loadAllStock, loadColourStock, loadSuppliers, loadPurchases, loadReturns])

  // ---------- lookups ----------
  const modelName = useMemo(() => new Map(models.map(m => [m.id, m.name])), [models])
  const typeName = useMemo(() => new Map(types.map(t => [t.id, t.name])), [types])
  const supplierName = useMemo(() => new Map(suppliers.map(s => [s.id, s.name])), [suppliers])
  const categories = useMemo(() => Array.from(new Set(types.map(t => t.category))), [types])
  const purchaseModels = useMemo(() => {
    const query = purchaseModelSearch.trim().toLowerCase()
    const filtered = models.filter(model => model.name.toLowerCase().includes(query))
    const selectedModel = models.find(model => model.id === pModel)
    return selectedModel && !filtered.some(model => model.id === selectedModel.id)
      ? [selectedModel, ...filtered]
      : filtered
  }, [models, pModel, purchaseModelSearch])
  const purchaseTypes = useMemo(() => {
    const query = purchasePartSearch.trim().toLowerCase()
    const filtered = types.filter(type => type.name.toLowerCase().includes(query))
    const selectedType = types.find(type => type.id === pType)
    return selectedType && !filtered.some(type => type.id === selectedType.id)
      ? [selectedType, ...filtered]
      : filtered
  }, [types, pType, purchasePartSearch])
  const isColourPart = useCallback(
    (typeId: string) => colourReady && !!types.find(t => t.id === typeId)?.has_colours,
    [colourReady, types]
  )

  // Colour choices for a model + part: Stock Master colours of that model,
  // plus any colour already in stock for it
  const coloursFor = useCallback((modelId: string, typeId?: string) => {
    const name = (modelName.get(modelId) || '').trim().toLowerCase()
    const seen = new Map<string, string>()
    const add = (c: string) => { const key = c.toLowerCase(); if (c && !seen.has(key)) seen.set(key, c) }
    for (const n of [name, ...(MODEL_ALIASES[name] || [])]) (modelColours[n] || []).forEach(add)
    if (typeId) colourStock.get(k(modelId, typeId))?.forEach((_, c) => add(c))
    return [...seen.values()]
  }, [modelName, modelColours, colourStock])

  // ---------- actions ----------
  async function applyMovement(args: {
    modelId: string; typeId: string; movement: string; delta: number
    unitCost?: number | null; supplierId?: string | null; reference?: string | null
    note?: string | null; date?: string | null; colour?: string | null
  }): Promise<boolean> {
    setBusy(true)
    const colourPart = isColourPart(args.typeId)
    const { data, error } = await supabase.rpc(colourPart ? 'parts_colour_movement' : 'parts_apply_movement', {
      ...(colourPart ? { p_colour: args.colour || null } : {}),
      p_model: args.modelId,
      p_type: args.typeId,
      p_movement: args.movement,
      p_delta: args.delta,
      p_unit_cost: args.unitCost ?? null,
      p_supplier: args.supplierId ?? null,
      p_reference: args.reference ?? null,
      p_note: args.note ?? null,
      p_date: args.date ?? null,
    })
    setBusy(false)
    if (error) {
      flash(error.message, 'error')
      return false
    }
    setStock(prev => {
      const next = new Map(prev)
      const key = k(args.modelId, args.typeId)
      next.set(key, { qty: data as number, min: prev.get(key)?.min ?? 0 })
      return next
    })
    if (colourPart) await loadColourStock()
    return true
  }

  // Stock of one colour ('' = No colour) in a cell
  function colourQty(modelId: string, typeId: string, colour: string) {
    const total = stock.get(k(modelId, typeId))?.qty ?? 0
    return colourSplit(total, colourStock.get(k(modelId, typeId))).find(r => r.colour === colour)?.qty ?? 0
  }
  const cellLabel = (modelId: string, typeId: string, colour?: string | null) =>
    `${modelName.get(modelId)} / ${typeName.get(typeId)}${isColourPart(typeId) ? ` (${colourLabel(colour || '')})` : ''}`

  async function handleDeduct(modelId: string, typeId: string, qty: number, note: string, colour = NO_COLOUR) {
    if (!Number.isInteger(qty) || qty <= 0) { flash('Enter a quantity of 1 or more.', 'error'); return false }
    const have = isColourPart(typeId) ? colourQty(modelId, typeId, colour) : stock.get(k(modelId, typeId))?.qty ?? 0
    if (qty > have) { flash(`Not enough stock: only ${have} in stock.`, 'error'); return false }
    const ok = await applyMovement({ modelId, typeId, movement: 'use', delta: -qty, note, colour })
    if (ok) flash(`Deducted ${qty} - ${cellLabel(modelId, typeId, colour)}.`)
    return ok
  }

  async function handleSetCount(modelId: string, typeId: string, newCount: number, note: string, colour = NO_COLOUR) {
    if (!Number.isInteger(newCount) || newCount < 0) { flash('Enter a count of 0 or more.', 'error'); return false }
    const have = isColourPart(typeId) ? colourQty(modelId, typeId, colour) : stock.get(k(modelId, typeId))?.qty ?? 0
    if (newCount === have) { flash('That is already the current count.', 'error'); return false }
    const ok = await applyMovement({ modelId, typeId, movement: 'adjust', delta: newCount - have, note: note || 'Stock count correction', colour })
    if (ok) flash(`Count set to ${newCount}${isColourPart(typeId) ? ` for ${colourLabel(colour)}` : ''}.`)
    return ok
  }

  async function handleSetMin(modelId: string, typeId: string, min: number, colour = NO_COLOUR) {
    if (!Number.isInteger(min) || min < 0) { flash('Enter a minimum of 0 or more.', 'error'); return false }
    if (isColourPart(typeId) && colour) {
      setBusy(true)
      const { error } = await supabase.rpc('parts_colour_set_min', { p_model: modelId, p_type: typeId, p_colour: colour, p_min: min })
      setBusy(false)
      if (error) { flash(error.message, 'error'); return false }
      await loadColourStock()
      flash(`Minimum for ${colour} set to ${min}.`)
      return true
    }
    setBusy(true)
    const { error } = await supabase.rpc('parts_set_min', { p_model: modelId, p_type: typeId, p_min: min })
    setBusy(false)
    if (error) { flash(error.message, 'error'); return false }
    setStock(prev => {
      const next = new Map(prev)
      const key = k(modelId, typeId)
      next.set(key, { qty: prev.get(key)?.qty ?? 0, min })
      return next
    })
    flash(`Minimum set to ${min}.`)
    return true
  }

  async function handleCreateReturn(modelId: string, typeId: string, qty: number, supplierId: string, reason: string, colour = NO_COLOUR) {
    if (!Number.isInteger(qty) || qty <= 0) { flash('Enter a quantity of 1 or more.', 'error'); return false }
    const colourPart = isColourPart(typeId)
    const have = colourPart ? colourQty(modelId, typeId, colour) : stock.get(k(modelId, typeId))?.qty ?? 0
    if (qty > have) { flash(`Not enough stock: only ${have} in stock.`, 'error'); return false }
    if (!reason.trim()) { flash('Please enter the reason for the return.', 'error'); return false }
    setBusy(true)
    const args = { p_model: modelId, p_type: typeId, p_qty: qty, p_supplier: supplierId || null, p_reason: reason.trim() }
    const { error } = colourPart
      ? await supabase.rpc('parts_colour_create_return', { ...args, p_colour: colour || null })
      : await supabase.rpc('parts_create_return', args)
    setBusy(false)
    if (error) { flash(error.message, 'error'); return false }
    await Promise.all([loadAllStock(), loadColourStock(), loadReturns()])
    flash(`${qty} part(s) marked as returned to supplier.`)
    return true
  }

  async function handleResolveReturn(id: string, status: 'Replaced' | 'Credited' | 'Rejected' | 'Cancelled') {
    setBusy(true)
    const { error } = await supabase.rpc(colourReady ? 'parts_colour_resolve_return' : 'parts_resolve_return', { p_return: id, p_status: status, p_note: null })
    setBusy(false)
    if (error) { flash(error.message, 'error'); return }
    await Promise.all([loadAllStock(), loadColourStock(), loadReturns()])
    flash(
      status === 'Replaced' ? 'Replacement received - stock updated.' :
      status === 'Cancelled' ? 'Return cancelled - parts are back in stock.' :
      `Return marked ${status}.`
    )
  }

  // Move pieces between colours (total unchanged), e.g. No colour -> Black
  async function handleAssignColour(modelId: string, typeId: string, from: string, to: string, qty: number) {
    if (!Number.isInteger(qty) || qty <= 0) { flash('Enter a quantity of 1 or more.', 'error'); return false }
    if (!to.trim() && !from) { flash('Choose the colour to give them.', 'error'); return false }
    if (from.toLowerCase() === to.trim().toLowerCase()) { flash('Choose two different colours.', 'error'); return false }
    const have = colourQty(modelId, typeId, from)
    if (qty > have) { flash(`Only ${have} in ${colourLabel(from)}.`, 'error'); return false }
    setBusy(true)
    const { error } = await supabase.rpc('parts_colour_assign', {
      p_model: modelId, p_type: typeId, p_from: from || null, p_to: to.trim() || null, p_qty: qty,
    })
    setBusy(false)
    if (error) { flash(error.message, 'error'); return false }
    await loadColourStock()
    flash(`Moved ${qty} from ${colourLabel(from)} to ${colourLabel(to.trim())}.`)
    return true
  }

  async function addSupplier(name: string) {
    const clean = name.trim()
    if (!clean) return null
    const existing = suppliers.find(s => s.name.toLowerCase() === clean.toLowerCase())
    if (existing) return existing.id
    const { data, error } = await supabase.from('parts_suppliers').insert({ name: clean }).select('id, name').single()
    if (error || !data) { flash(error?.message || 'Could not add supplier.', 'error'); return null }
    setSuppliers(prev => [...prev, data].sort((a, b) => a.name.localeCompare(b.name)))
    return data.id as string
  }

  async function handlePurchaseSubmit(e: React.FormEvent) {
    e.preventDefault()
    const qty = parseInt(pQty, 10)
    if (!pModel || !pType) { flash('Choose the model and the part.', 'error'); return }
    if (!Number.isInteger(qty) || qty <= 0) { flash('Enter the purchased quantity (1 or more).', 'error'); return }
    if (isColourPart(pType) && !pColour.trim()) { flash('Choose the colour for this part.', 'error'); return }
    const cost = pCost.trim() === '' ? null : Number(pCost)
    if (cost !== null && (Number.isNaN(cost) || cost < 0)) { flash('Price must be a number, or leave it empty.', 'error'); return }

    let supplierId: string | null = pSupplier || null
    if (!supplierId && newSupplier.trim()) {
      supplierId = await addSupplier(newSupplier)
      if (!supplierId) return
    }

    const ok = await applyMovement({
      modelId: pModel, typeId: pType, movement: 'purchase', delta: qty,
      unitCost: cost, supplierId, reference: pRef, note: pNote, date: pDate || null,
      colour: isColourPart(pType) ? pColour.trim() : null,
    })
    if (ok) {
      await loadPurchases()
      flash(`Added ${qty} - ${cellLabel(pModel, pType, pColour.trim())}.`)
      setPQty(''); setPCost(''); setPRef(''); setPNote(''); setNewSupplier('')
    }
  }

  async function exportPurchases() {
    setPurchaseExportError('')
    if (!purchaseExportFrom || !purchaseExportTo || purchaseExportFrom > purchaseExportTo) {
      setPurchaseExportError('Choose a valid date range with From on or before To.')
      return
    }

    setPurchaseExporting(true)
    setPurchaseExportProgress(0)
    try {
      const [modelsResult, typesResult, suppliersResult] = await Promise.all([
        supabase.from('parts_models').select('id, name'),
        supabase.from('parts_types').select('id, name'),
        supabase.from('parts_suppliers').select('id, name'),
      ])
      const lookupError = modelsResult.error || typesResult.error || suppliersResult.error
      if (lookupError) throw new Error(lookupError.message)

      const modelNames = new Map((modelsResult.data || []).map(row => [row.id, row.name]))
      const typeNames = new Map((typesResult.data || []).map(row => [row.id, row.name]))
      const supplierNames = new Map((suppliersResult.data || []).map(row => [row.id, row.name]))
      const rows: PurchaseMovement[] = []

      for (let offset = 0; ; offset += PAGE_CHUNK) {
        const { data, error } = await supabase
          .from('parts_movements')
          .select('*')
          .eq('movement_type', 'purchase')
          .gte('movement_date', purchaseExportFrom)
          .lte('movement_date', purchaseExportTo)
          .order('movement_date', { ascending: false })
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .range(offset, offset + PAGE_CHUNK - 1)

        if (error) throw new Error(error.message)
        const batch = data || []
        rows.push(...batch)
        setPurchaseExportProgress(rows.length)
        if (batch.length < PAGE_CHUNK) break
      }

      if (rows.length === 0) throw new Error('No purchases found in the selected date range.')

      const sheetRows = rows.map(row => ({
        'Purchase Date': row.movement_date,
        Model: modelNames.get(row.model_id) || modelName.get(row.model_id) || row.model_id,
        Part: typeNames.get(row.type_id) || typeName.get(row.type_id) || row.type_id,
        Colour: row.colour || '',
        Quantity: row.qty_change,
        'Unit Cost': row.unit_cost ?? '',
        'Total Cost': row.unit_cost == null ? '' : Number(row.unit_cost) * row.qty_change,
        Supplier: row.supplier_id
          ? supplierNames.get(row.supplier_id) || supplierName.get(row.supplier_id) || row.supplier_id
          : '',
        'Invoice / Bill No.': row.reference || '',
        Note: row.note || '',
        'Logged By': row.performed_by
          ? userNames.get(row.performed_by) || row.performed_by
          : '',
        'Logged At (Dubai)': row.created_at
          ? new Date(row.created_at).toLocaleString('en-GB', { timeZone: 'Asia/Dubai' })
          : '',
        'Movement ID': row.id,
      }))
      const worksheet = XLSX.utils.json_to_sheet(sheetRows)
      const workbook = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Purchase log')
      XLSX.writeFile(workbook, `Parts_Purchases_${purchaseExportFrom}_to_${purchaseExportTo}.xlsx`)
    } catch (error: unknown) {
      setPurchaseExportError(error instanceof Error ? error.message : 'Could not export purchase logs.')
    } finally {
      setPurchaseExporting(false)
    }
  }

  async function handleAddItem(e: React.FormEvent) {
    e.preventDefault()
    const name = addName.trim()
    if (!name || !showAdd) return
    setBusy(true)
    if (showAdd === 'model') {
      const next = (models[models.length - 1]?.sort_order ?? 0) + 1
      const { data, error } = await supabase.from('parts_models').insert({ name, sort_order: next }).select('id, name, sort_order').single()
      setBusy(false)
      if (error || !data) { flash(error?.message || 'Could not add model.', 'error'); return }
      setModels(prev => [...prev, data])
    } else {
      const category = addCategory.trim() || 'Other'
      const next = (types.filter(t => t.category === category).reduce((mx, t) => Math.max(mx, t.sort_order), 0)) + 1
      const row: Record<string, unknown> = { name, category, sort_order: next }
      if (colourReady && addColours) row.has_colours = true
      const { data, error } = await supabase.from('parts_types').insert(row).select('*').single()
      setBusy(false)
      if (error || !data) { flash(error?.message || 'Could not add part type.', 'error'); return }
      setTypes(prev => [...prev, data].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)))
    }
    flash(`${showAdd === 'model' ? 'Model' : 'Part type'} "${name}" added.`)
    setAddName(''); setAddCategory(''); setAddColours(false); setShowAdd(null)
  }

  function pickRename(target: string) {
    setRenameTarget(target)
    const [kind, id] = target.split('|')
    if (kind === 't') { const t = types.find(x => x.id === id); setRenameName(t?.name || ''); setRenameCategory(t?.category || ''); setRenameColours(!!t?.has_colours) }
    else { setRenameName(''); setRenameCategory(''); setRenameColours(false) }
  }

  async function handleRename(e: React.FormEvent) {
    e.preventDefault()
    const [kind, id] = renameTarget.split('|')
    const name = renameName.trim()
    if (!id || !name) return
    setBusy(true)
    if (kind === 't') {
      const old = types.find(t => t.id === id)
      const category = renameCategory.trim() || old?.category || 'Other'
      const changes: Record<string, unknown> = { name, category }
      if (colourReady) changes.has_colours = renameColours
      const { error } = await supabase.from('parts_types').update(changes).eq('id', id)
      setBusy(false)
      if (error) { flash(error.code === '23505' ? 'A part with that name already exists.' : error.message, 'error'); return }
      setTypes(prev => prev.map(t => (t.id === id ? { ...t, ...changes } as PartType : t)))
      flash(old?.name === name ? `Part "${name}" saved.` : `Part "${old?.name}" renamed to "${name}".`)
    }
    setRenameTarget(''); setRenameName(''); setRenameCategory(''); setShowAdd(null)
  }

  async function handleDeletePart() {
    const [kind, id] = renameTarget.split('|')
    const part = types.find(t => t.id === id)
    if (kind !== 't' || !part) return
    if (!window.confirm(`Delete the part "${part.name}"?\n\nIf it was never used it is deleted for good. If it has history it is hidden instead, and its history is kept.`)) return
    setBusy(true)
    try {
      const res = await fetch('/api/parts/types/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) { flash(json.error || 'Could not delete the part.', 'error'); return }
      setTypes(prev => prev.filter(t => t.id !== id))
      setStock(prev => { const next = new Map(prev); [...next.keys()].forEach(key => { if (key.endsWith(`|${id}`)) next.delete(key) }); return next })
      flash(json.result === 'hidden'
        ? `"${part.name}" has history, so it was hidden instead of deleted.`
        : `Part "${part.name}" deleted.`)
      setRenameTarget(''); setRenameName(''); setRenameCategory(''); setShowAdd(null)
    } finally {
      setBusy(false)
    }
  }

  function goPurchase(modelId: string, typeId: string, colour = '') {
    setPModel(modelId); setPType(typeId); setPColour(colour)
    setSelected(null)
    setTab('purchases')
  }

  // ---------- derived ----------
  const lastBuy = useMemo(() => {
    const map = new Map<string, any>()
    for (const p of purchases) {
      const key = k(p.model_id, p.type_id)
      if (!map.has(key)) map.set(key, p) // purchases are newest first
    }
    return map
  }, [purchases])

  const reorderRows = useMemo(() => {
    const rows: { model: Model; type: PartType; qty: number; min: number; colour?: string }[] = []
    const mById = new Map(models.map(m => [m.id, m]))
    const tById = new Map(types.map(t => [t.id, t]))
    stock.forEach((cell, key) => {
      if (cell.min > 0 && cell.qty < cell.min) {
        const [mid, tid] = key.split('|')
        const model = mById.get(mid); const type = tById.get(tid)
        if (model && type) rows.push({ model, type, qty: cell.qty, min: cell.min })
      }
    })
    colourStock.forEach((cols, key) => {
      const [mid, tid] = key.split('|')
      const model = mById.get(mid); const type = tById.get(tid)
      if (!model || !type?.has_colours) return
      cols.forEach((c, colour) => { if (c.min > 0 && c.qty < c.min) rows.push({ model, type, qty: c.qty, min: c.min, colour }) })
    })
    rows.sort((a, b) => a.type.category.localeCompare(b.type.category) || a.type.sort_order - b.type.sort_order || a.model.sort_order - b.model.sort_order)
    return rows
  }, [stock, colourStock, models, types])

  if (loading) return <div className="p-8 text-center text-sm text-gray-500">Loading Parts Inventory...</div>

  if (loadError) {
    return (
      <div className="max-w-3xl mx-auto bg-red-50 border border-red-200 text-red-800 p-5 rounded-lg text-sm space-y-2">
        <p className="font-bold">Parts Inventory could not load.</p>
        <p>{loadError}</p>
        <p>If this says a table does not exist, run <span className="font-mono">parts-inventory-setup.sql</span> in your MAIN project&apos;s SQL Editor first.</p>
      </div>
    )
  }

  const lowCount = reorderRows.length
  const pendingReturns = returns.filter(r => r.status === 'Pending').length

  return (
    <div className="space-y-5">
      <div className="bg-white p-6 rounded-lg shadow-sm border flex flex-wrap justify-between items-center gap-4">
        <div>
          <h2 className="text-xl font-bold text-gray-900">Parts Inventory</h2>
          <p className="text-sm text-gray-500 mt-1">Stock by model and part. Add stock in Purchases; click a cell in Stock to deduct it.</p>
        </div>
        <div className="flex gap-2 text-sm flex-wrap">
          {([
            ['stock', 'Stock'],
            ['purchases', 'Purchases'],
            ['returns', `Returns${pendingReturns ? ` (${pendingReturns})` : ''}`],
            ['reorder', `Reorder${lowCount ? ` (${lowCount})` : ''}`],
          ] as [Tab, string][]).map(([id, label]) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={`px-4 py-2 rounded-lg font-medium cursor-pointer ${tab === id ? 'bg-slate-900 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {msg && (
        <div className={`p-3 rounded-lg text-sm font-medium border ${msg.type === 'success' ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-red-50 text-red-800 border-red-200'}`}>
          {msg.text}
        </div>
      )}

      {/* ====================== STOCK ====================== */}
      {tab === 'stock' && (
        <div className="bg-white rounded-lg shadow-sm border p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search model or part name..."
              className="border border-gray-300 rounded-lg px-3 py-2 text-sm w-64 outline-none focus:ring-2 focus:ring-slate-900"
            />
            <select
              value={catFilter}
              onChange={e => setCatFilter(e.target.value)}
              className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white outline-none focus:ring-2 focus:ring-slate-900"
            >
              <option value="All">All categories</option>
              {categories.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <div className="flex items-center gap-3 text-xs text-gray-600 ml-2">
              <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-red-200 inline-block" /> below minimum</span>
              <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-emerald-200 inline-block" /> in stock</span>
            </div>
            <div className="ml-auto flex gap-2">
              <button onClick={() => { setShowAdd(showAdd === 'model' ? null : 'model'); setAddName('') }} className="border border-gray-300 text-gray-700 px-3 py-2 rounded-lg text-xs cursor-pointer hover:bg-gray-50">+ Model</button>
              <button onClick={() => { setShowAdd(showAdd === 'type' ? null : 'type'); setAddName('') }} className="border border-gray-300 text-gray-700 px-3 py-2 rounded-lg text-xs cursor-pointer hover:bg-gray-50">+ Part type</button>
              <button onClick={() => { setShowAdd(showAdd === 'rename' ? null : 'rename'); pickRename('') }} className="border border-gray-300 text-gray-700 px-3 py-2 rounded-lg text-xs cursor-pointer hover:bg-gray-50">✎ Edit / delete parts</button>
            </div>
          </div>

          {showAdd === 'rename' && (
            <form onSubmit={handleRename} className="flex flex-wrap gap-2 p-3 bg-slate-50 border rounded-lg">
              <select
                autoFocus
                value={renameTarget}
                onChange={e => pickRename(e.target.value)}
                className="w-56 border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white outline-none focus:ring-2 focus:ring-slate-900"
              >
                <option value="">Choose a part…</option>
                {categories.map(c => (
                  <optgroup key={c} label={`Parts · ${c}`}>
                    {types.filter(t => t.category === c).map(t => <option key={t.id} value={`t|${t.id}`}>{t.name}</option>)}
                  </optgroup>
                ))}
              </select>
              <input
                value={renameName}
                onChange={e => setRenameName(e.target.value)}
                disabled={!renameTarget}
                placeholder="New name"
                className="flex-1 min-w-[200px] border border-gray-300 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-slate-900 disabled:bg-gray-100"
              />
              {renameTarget.startsWith('t|') && (
                <>
                  <input
                    list="parts-categories-rename"
                    value={renameCategory}
                    onChange={e => setRenameCategory(e.target.value)}
                    placeholder="Category"
                    className="w-52 border border-gray-300 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-slate-900"
                  />
                  <datalist id="parts-categories-rename">{categories.map(c => <option key={c} value={c} />)}</datalist>
                  {colourReady && (
                    <label className="flex items-center gap-1.5 text-sm text-gray-700 px-1">
                      <input type="checkbox" checked={renameColours} onChange={e => setRenameColours(e.target.checked)} />
                      Has colours
                    </label>
                  )}
                </>
              )}
              <button type="submit" disabled={busy || !renameTarget || !renameName.trim()} className="bg-slate-900 text-white px-4 py-2 rounded-lg text-sm disabled:opacity-40 cursor-pointer">Save</button>
              <button type="button" onClick={handleDeletePart} disabled={busy || !renameTarget} className="border border-red-300 text-red-600 hover:bg-red-50 px-4 py-2 rounded-lg text-sm disabled:opacity-40 cursor-pointer">Delete part</button>
              <p className="w-full text-[11px] text-gray-500">Renaming keeps all stock, purchases and history. They are linked by ID, not by name.{colourReady && ' "Has colours" makes the part ask for a colour (e.g. Back Glass, Housing, Charging Port).'}</p>
            </form>
          )}

          {(showAdd === 'model' || showAdd === 'type') && (
            <form onSubmit={handleAddItem} className="flex flex-wrap gap-2 p-3 bg-slate-50 border rounded-lg">
              <input
                autoFocus
                value={addName}
                onChange={e => setAddName(e.target.value)}
                placeholder={showAdd === 'model' ? 'New model name, e.g. iPhone 17 Air' : 'New part name'}
                className="flex-1 min-w-[200px] border border-gray-300 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-slate-900"
              />
              {showAdd === 'type' && (
                <>
                  <input
                    list="parts-categories"
                    value={addCategory}
                    onChange={e => setAddCategory(e.target.value)}
                    placeholder="Category"
                    className="w-52 border border-gray-300 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-slate-900"
                  />
                  <datalist id="parts-categories">{categories.map(c => <option key={c} value={c} />)}</datalist>
                  {colourReady && (
                    <label className="flex items-center gap-1.5 text-sm text-gray-700 px-1">
                      <input type="checkbox" checked={addColours} onChange={e => setAddColours(e.target.checked)} />
                      Has colours
                    </label>
                  )}
                </>
              )}
              <button type="submit" disabled={busy || !addName.trim()} className="bg-slate-900 text-white px-4 py-2 rounded-lg text-sm disabled:opacity-40 cursor-pointer">Add</button>
            </form>
          )}

          <StockGrid
            models={models}
            types={types}
            stock={stock}
            colourStock={colourReady ? colourStock : undefined}
            search={search}
            catFilter={catFilter}
            onSelect={(m, t) => setSelected({ modelId: m, typeId: t })}
          />
        </div>
      )}

      {/* ====================== PURCHASES ====================== */}
      {tab === 'purchases' && (
        <div className="space-y-5">
          <form onSubmit={handlePurchaseSubmit} className="bg-white rounded-lg shadow-sm border p-5 space-y-4">
            <h3 className="font-semibold text-gray-800">Record a purchase <span className="text-xs font-normal text-gray-500">- adds the quantity to stock automatically</span></h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <span className="block text-xs font-medium text-gray-600 mb-1">Model</span>
                <div className="relative">
                  <div
                    className="w-full bg-white text-gray-900 border border-gray-300 p-2.5 rounded-lg flex items-center justify-between focus-within:ring-2 focus-within:ring-slate-900"
                    onClick={() => setPurchaseDropdownOpen('model')}
                  >
                    <input
                      type="text"
                      value={purchaseDropdownOpen === 'model' ? purchaseModelSearch : modelName.get(pModel) || ''}
                      onFocus={() => {
                        setPurchaseModelSearch('')
                        setPurchaseDropdownOpen('model')
                      }}
                      onChange={e => {
                        setPurchaseModelSearch(e.target.value)
                        setPurchaseDropdownOpen('model')
                      }}
                      className="w-full bg-transparent text-gray-900 placeholder:text-gray-400 outline-none"
                      placeholder="Search or choose a model..."
                    />
                    <span className="text-gray-400 text-xs">▼</span>
                  </div>
                  {purchaseDropdownOpen === 'model' && (
                    <>
                      <div className="fixed inset-0 z-10" onClick={() => setPurchaseDropdownOpen(null)} />
                      <div className="absolute z-20 mt-1 w-full bg-white border border-gray-200 rounded-lg shadow-lg max-h-60 overflow-y-auto">
                        {purchaseModels.length === 0 ? (
                          <div className="p-3 text-sm text-gray-500">No models found</div>
                        ) : purchaseModels.map(model => (
                          <button
                            type="button"
                            key={model.id}
                            onClick={() => {
                              setPModel(model.id)
                              setPurchaseModelSearch('')
                              setPurchaseDropdownOpen(null)
                            }}
                            className={`p-3 cursor-pointer text-sm border-b last:border-none ${
                              pModel === model.id ? 'bg-slate-100 text-slate-900 font-medium' : 'hover:bg-slate-50 text-gray-800'
                            } block w-full text-left`}
                          >
                            {model.name}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>
              <div>
                <span className="block text-xs font-medium text-gray-600 mb-1">Part</span>
                <div className="relative">
                  <div
                    className="w-full bg-white text-gray-900 border border-gray-300 p-2.5 rounded-lg flex items-center justify-between focus-within:ring-2 focus-within:ring-slate-900"
                    onClick={() => setPurchaseDropdownOpen('part')}
                  >
                    <input
                      type="text"
                      value={purchaseDropdownOpen === 'part' ? purchasePartSearch : typeName.get(pType) || ''}
                      onFocus={() => {
                        setPurchasePartSearch('')
                        setPurchaseDropdownOpen('part')
                      }}
                      onChange={e => {
                        setPurchasePartSearch(e.target.value)
                        setPurchaseDropdownOpen('part')
                      }}
                      className="w-full bg-transparent text-gray-900 placeholder:text-gray-400 outline-none"
                      placeholder="Search or choose a part..."
                    />
                    <span className="text-gray-400 text-xs">▼</span>
                  </div>
                  {purchaseDropdownOpen === 'part' && (
                    <>
                      <div className="fixed inset-0 z-10" onClick={() => setPurchaseDropdownOpen(null)} />
                      <div className="absolute z-20 mt-1 w-full bg-white border border-gray-200 rounded-lg shadow-lg max-h-60 overflow-y-auto">
                        {purchaseTypes.length === 0 ? (
                          <div className="p-3 text-sm text-gray-500">No parts found</div>
                        ) : categories.map(category => {
                          const categoryTypes = purchaseTypes.filter(type => type.category === category)
                          if (categoryTypes.length === 0) return null
                          return (
                            <div key={category}>
                              <div className="px-3 py-1.5 bg-gray-50 text-[11px] font-semibold uppercase text-gray-500">{category}</div>
                              {categoryTypes.map(type => (
                                <button
                                  type="button"
                                  key={type.id}
                                  onClick={() => {
                                    setPType(type.id)
                                    setPurchasePartSearch('')
                                    setPurchaseDropdownOpen(null)
                                  }}
                                  className={`p-3 cursor-pointer text-sm border-b last:border-none ${
                                    pType === type.id ? 'bg-slate-100 text-slate-900 font-medium' : 'hover:bg-slate-50 text-gray-800'
                                  } block w-full text-left`}
                                >
                                  {type.name}
                                </button>
                              ))}
                            </div>
                          )
                        })}
                      </div>
                    </>
                  )}
                </div>
              </div>
              {isColourPart(pType) && (
                <Field label="Colour">
                  <input
                    list="parts-purchase-colours"
                    value={pColour}
                    onChange={e => setPColour(e.target.value)}
                    className={inputCls}
                    placeholder={pModel ? 'Choose or type a colour' : 'Choose the model first'}
                  />
                  <datalist id="parts-purchase-colours">
                    {pModel && coloursFor(pModel, pType).map(c => <option key={c} value={c} />)}
                  </datalist>
                </Field>
              )}
              <Field label="Quantity bought">
                <input type="number" min={1} step={1} value={pQty} onChange={e => setPQty(e.target.value)} className={inputCls} placeholder="e.g. 10" />
              </Field>
              <Field label="Price per piece (optional)">
                <input type="number" min={0} step="0.01" value={pCost} onChange={e => setPCost(e.target.value)} className={inputCls} placeholder="AED" />
              </Field>
              <Field label="Supplier (optional)">
                <select value={pSupplier} onChange={e => setPSupplier(e.target.value)} className={inputCls}>
                  <option value="">-- None --</option>
                  {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </Field>
              <Field label="...or add a new supplier">
                <input value={newSupplier} onChange={e => setNewSupplier(e.target.value)} disabled={!!pSupplier} className={`${inputCls} disabled:bg-gray-100`} placeholder="Supplier / shop name" />
              </Field>
              <Field label="Invoice / bill no. (optional)">
                <input value={pRef} onChange={e => setPRef(e.target.value)} className={inputCls} />
              </Field>
              <Field label="Purchase date">
                <input type="date" value={pDate} onChange={e => setPDate(e.target.value)} className={inputCls} />
              </Field>
              <Field label="Note (optional)">
                <input value={pNote} onChange={e => setPNote(e.target.value)} className={inputCls} />
              </Field>
            </div>
            <button type="submit" disabled={busy} className="bg-slate-900 text-white px-5 py-2.5 rounded-lg text-sm font-medium disabled:opacity-40 cursor-pointer">
              {busy ? 'Saving...' : 'Add to stock'}
            </button>
          </form>

          <div className="bg-white rounded-lg shadow-sm border p-5">
            <div className="flex flex-wrap justify-between items-end gap-3 mb-3">
              <h3 className="font-semibold text-gray-800">Recent purchases <span className="text-xs font-normal text-gray-500">(latest 50)</span></h3>
              <div className="flex flex-wrap items-end gap-2">
                <Field label="From">
                  <input type="date" value={purchaseExportFrom} onChange={e => setPurchaseExportFrom(e.target.value)} className={inputCls} />
                </Field>
                <Field label="To">
                  <input type="date" value={purchaseExportTo} onChange={e => setPurchaseExportTo(e.target.value)} className={inputCls} />
                </Field>
                <button
                  type="button"
                  onClick={exportPurchases}
                  disabled={purchaseExporting || !purchaseExportFrom || !purchaseExportTo}
                  className="bg-emerald-700 hover:bg-emerald-800 text-white px-3 py-2 rounded-lg text-sm font-medium disabled:opacity-40 cursor-pointer"
                >
                  {purchaseExporting ? `Exporting ${purchaseExportProgress.toLocaleString()}...` : 'Export Excel'}
                </button>
              </div>
            </div>
            {purchaseExportError && (
              <p className="mb-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-2">{purchaseExportError}</p>
            )}
            {purchases.length === 0 ? (
              <p className="text-sm text-gray-400 text-center p-6">No purchases recorded yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="bg-gray-50 border-b text-gray-600">
                    <tr>
                      <th className="p-2.5">Date</th><th className="p-2.5">Model</th><th className="p-2.5">Part</th>
                      <th className="p-2.5">Qty</th><th className="p-2.5">Price</th><th className="p-2.5">Total</th>
                      <th className="p-2.5">Supplier</th><th className="p-2.5">Invoice</th><th className="p-2.5">Logged By</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {purchases.slice(0, 50).map(p => (
                      <tr key={p.id} className="hover:bg-gray-50">
                        <td className="p-2.5 whitespace-nowrap">{p.movement_date}</td>
                        <td className="p-2.5">{modelName.get(p.model_id)}</td>
                        <td className="p-2.5">{typeName.get(p.type_id)}{p.colour && <span className="ml-1 text-xs text-violet-700">· {p.colour}</span>}</td>
                        <td className="p-2.5 font-semibold">+{p.qty_change}</td>
                        <td className="p-2.5">{p.unit_cost != null ? Number(p.unit_cost).toFixed(2) : '—'}</td>
                        <td className="p-2.5">{p.unit_cost != null ? (Number(p.unit_cost) * p.qty_change).toFixed(2) : '—'}</td>
                        <td className="p-2.5">{p.supplier_id ? supplierName.get(p.supplier_id) || '—' : '—'}</td>
                        <td className="p-2.5">{p.reference || '—'}</td>
                        <td className="p-2.5 text-gray-500">{userNames.get(p.performed_by) || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ====================== RETURNS ====================== */}
      {tab === 'returns' && (
        <div className="bg-white rounded-lg shadow-sm border p-5 space-y-3">
          <div className="flex flex-wrap justify-between items-center gap-3">
            <div>
              <h3 className="font-semibold text-gray-800">Quality returns to supplier / shop</h3>
              <p className="text-xs text-gray-500">Start a return from a cell in Stock. The parts leave stock now; when the supplier answers, close it here.</p>
            </div>
            <select value={returnFilter} onChange={e => setReturnFilter(e.target.value as any)} className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white">
              <option value="Pending">Waiting for supplier</option>
              <option value="All">All returns</option>
            </select>
          </div>
          {(() => {
            const rows = returns.filter(r => returnFilter === 'All' || r.status === 'Pending')
            if (rows.length === 0) return <p className="text-sm text-gray-400 text-center p-6">Nothing here.</p>
            return (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="bg-gray-50 border-b text-gray-600">
                    <tr>
                      <th className="p-2.5">Date</th><th className="p-2.5">Model</th><th className="p-2.5">Part</th>
                      <th className="p-2.5">Qty</th><th className="p-2.5">Supplier</th><th className="p-2.5">Reason</th>
                      <th className="p-2.5">Status</th><th className="p-2.5">Close it</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {rows.map(r => (
                      <tr key={r.id} className="hover:bg-gray-50 align-top">
                        <td className="p-2.5 whitespace-nowrap">{new Date(r.created_at).toLocaleDateString()}</td>
                        <td className="p-2.5">{modelName.get(r.model_id)}</td>
                        <td className="p-2.5">{typeName.get(r.type_id)}{r.colour && <span className="ml-1 text-xs text-violet-700">· {r.colour}</span>}</td>
                        <td className="p-2.5 font-semibold">{r.qty}</td>
                        <td className="p-2.5">{r.supplier_id ? supplierName.get(r.supplier_id) || '—' : '—'}</td>
                        <td className="p-2.5 max-w-xs">{r.reason}</td>
                        <td className="p-2.5">
                          <span className={`px-2 py-0.5 rounded text-xs font-semibold ${
                            r.status === 'Pending' ? 'bg-amber-100 text-amber-800' :
                            r.status === 'Replaced' ? 'bg-emerald-100 text-emerald-800' :
                            r.status === 'Credited' ? 'bg-blue-100 text-blue-800' : 'bg-gray-200 text-gray-700'
                          }`}>{r.status}</span>
                        </td>
                        <td className="p-2.5">
                          {r.status === 'Pending' ? (
                            <div className="flex flex-wrap gap-1.5">
                              <button disabled={busy} onClick={() => handleResolveReturn(r.id, 'Replaced')} className="bg-emerald-600 text-white px-2 py-1 rounded text-xs cursor-pointer disabled:opacity-40" title="Supplier sent a replacement - adds it back to stock">Replacement received</button>
                              <button disabled={busy} onClick={() => handleResolveReturn(r.id, 'Credited')} className="bg-blue-600 text-white px-2 py-1 rounded text-xs cursor-pointer disabled:opacity-40" title="Refund / credit - no stock change">Credited</button>
                              <button disabled={busy} onClick={() => handleResolveReturn(r.id, 'Rejected')} className="bg-gray-600 text-white px-2 py-1 rounded text-xs cursor-pointer disabled:opacity-40" title="Supplier refused - no stock change">Rejected</button>
                              <button disabled={busy} onClick={() => handleResolveReturn(r.id, 'Cancelled')} className="border border-gray-300 text-gray-700 px-2 py-1 rounded text-xs cursor-pointer disabled:opacity-40" title="Returned by mistake - puts it back in stock">Back to stock</button>
                            </div>
                          ) : (
                            <span className="text-xs text-gray-400">{r.resolved_at ? new Date(r.resolved_at).toLocaleDateString() : ''}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          })()}
        </div>
      )}

      {/* ====================== REORDER ====================== */}
      {tab === 'reorder' && (
        <div className="bg-white rounded-lg shadow-sm border p-5 space-y-3">
          <div className="flex flex-wrap justify-between items-center gap-3">
            <div>
              <h3 className="font-semibold text-gray-800">Parts below the minimum you set</h3>
              <p className="text-xs text-gray-500">Suggested quantity = minimum minus what is in stock. Last supplier and price come from your latest purchase of that part.</p>
            </div>
            {reorderRows.length > 0 && (
              <button
                onClick={() => {
                  const text = reorderRows.map(r => `${r.model.name} - ${r.type.name}${r.colour ? ` (${r.colour})` : ''}: need ${r.min - r.qty} (have ${r.qty}, min ${r.min})`).join('\n')
                  navigator.clipboard?.writeText(text).then(() => flash('Reorder list copied.'), () => flash('Could not copy.', 'error'))
                }}
                className="border border-gray-300 text-gray-700 px-3 py-2 rounded-lg text-xs cursor-pointer hover:bg-gray-50"
              >
                Copy list
              </button>
            )}
          </div>
          {reorderRows.length === 0 ? (
            <p className="text-sm text-gray-400 text-center p-6">Nothing is below its minimum. (Minimums are set per part from the Stock tab.)</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-gray-50 border-b text-gray-600">
                  <tr>
                    <th className="p-2.5">Category</th><th className="p-2.5">Part</th><th className="p-2.5">Model</th>
                    <th className="p-2.5">In stock</th><th className="p-2.5">Min</th><th className="p-2.5">Suggest buying</th>
                    <th className="p-2.5">Last supplier</th><th className="p-2.5">Last price</th><th className="p-2.5"></th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {reorderRows.map(r => {
                    const last = lastBuy.get(k(r.model.id, r.type.id))
                    return (
                      <tr key={`${k(r.model.id, r.type.id)}|${r.colour ?? '*'}`} className="hover:bg-gray-50">
                        <td className="p-2.5 text-gray-500">{r.type.category}</td>
                        <td className="p-2.5">{r.type.name}{r.colour && <span className="ml-1 text-xs text-violet-700">· {r.colour}</span>}</td>
                        <td className="p-2.5">{r.model.name}</td>
                        <td className="p-2.5 font-semibold text-red-700">{r.qty}</td>
                        <td className="p-2.5">{r.min}</td>
                        <td className="p-2.5 font-semibold">{r.min - r.qty}</td>
                        <td className="p-2.5">{last?.supplier_id ? supplierName.get(last.supplier_id) || '—' : '—'}</td>
                        <td className="p-2.5">{last?.unit_cost != null ? Number(last.unit_cost).toFixed(2) : '—'}</td>
                        <td className="p-2.5">
                          <button onClick={() => goPurchase(r.model.id, r.type.id, r.colour || '')} className="bg-slate-900 text-white px-2.5 py-1 rounded text-xs cursor-pointer">Record purchase</button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ====================== CELL POPUP ====================== */}
      {selected && (
        <CellModal
          key={k(selected.modelId, selected.typeId)}
          modelId={selected.modelId}
          typeId={selected.typeId}
          modelLabel={modelName.get(selected.modelId) || ''}
          typeLabel={typeName.get(selected.typeId) || ''}
          cell={stock.get(k(selected.modelId, selected.typeId)) || { qty: 0, min: 0 }}
          colours={isColourPart(selected.typeId)
            ? colourSplit(stock.get(k(selected.modelId, selected.typeId))?.qty ?? 0, colourStock.get(k(selected.modelId, selected.typeId)))
            : null}
          colourChoices={coloursFor(selected.modelId, selected.typeId)}
          onAssign={handleAssignColour}
          suppliers={suppliers}
          busy={busy}
          userNames={userNames}
          supplierName={supplierName}
          message={msg}
          onClose={() => setSelected(null)}
          onDeduct={handleDeduct}
          onSetCount={handleSetCount}
          onSetMin={handleSetMin}
          onReturn={handleCreateReturn}
          onPurchase={goPurchase}
        />
      )}
    </div>
  )
}

const inputCls = 'w-full bg-white text-gray-900 border border-gray-300 rounded-lg p-2.5 text-sm outline-none focus:ring-2 focus:ring-slate-900'

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-xs font-medium text-gray-600 mb-1">{label}</span>
      {children}
    </label>
  )
}

// ---------------------------------------------------------------------------
// The grid (models down the side, part types across the top)
// ---------------------------------------------------------------------------
function StockGrid({ models, types, stock, colourStock, search, catFilter, onSelect }: {
  models: Model[]; types: PartType[]; stock: Map<string, StockCell>; colourStock?: Map<string, ColourMap>
  search: string; catFilter: string; onSelect: (modelId: string, typeId: string) => void
}) {
  // Search matches model names, part names, or both together:
  //   "15 pro"      -> rows for that model, all parts
  //   "lcd"         -> all models, only LCD columns
  //   "15 pro lcd"  -> that model and those parts (either order works)
  const q = search.trim().toLowerCase().replace(/\s+/g, ' ')
  const catTypes = types.filter(t => catFilter === 'All' || t.category === catFilter)
  const matchModels = (s: string) => models.filter(m => m.name.toLowerCase().includes(s))
  const matchTypes = (s: string) => catTypes.filter(t => t.name.toLowerCase().includes(s) || t.category.toLowerCase().includes(s))

  let visibleModels = models
  let visibleTypes = catTypes
  if (q) {
    const modelHits = matchModels(q)
    const typeHits = matchTypes(q)
    if (modelHits.length > 0) visibleModels = modelHits
    else if (typeHits.length > 0) visibleTypes = typeHits
    else {
      // Try every split into a model part and a part-name part, both orders.
      // Prefer the longest model text, so "15 pro max lcd" means model "15 pro max".
      const words = q.split(' ')
      let found = false
      for (let i = words.length - 1; i >= 1 && !found; i--) {
        for (const [mText, tText] of [[words.slice(0, i).join(' '), words.slice(i).join(' ')], [words.slice(words.length - i).join(' '), words.slice(0, words.length - i).join(' ')]]) {
          const ms = matchModels(mText)
          const ts = matchTypes(tText)
          if (ms.length > 0 && ts.length > 0) { visibleModels = ms; visibleTypes = ts; found = true; break }
        }
      }
      if (!found) { visibleModels = []; visibleTypes = [] }
    }
  }

  // Category bands above the part names
  const groups: { category: string; count: number }[] = []
  visibleTypes.forEach(t => {
    const last = groups[groups.length - 1]
    if (last && last.category === t.category) last.count++
    else groups.push({ category: t.category, count: 1 })
  })

  const totals = new Map<string, number>()
  stock.forEach((cell, key) => {
    const tid = key.split('|')[1]
    totals.set(tid, (totals.get(tid) || 0) + cell.qty)
  })

  if (visibleTypes.length === 0 || visibleModels.length === 0) {
    return <p className="text-sm text-gray-400 text-center p-8">Nothing matches.</p>
  }

  return (
    <div className="overflow-auto max-h-[70vh] border rounded-lg">
      <table className="border-separate border-spacing-0 text-xs">
        <thead>
          <tr>
            <th className="sticky left-0 top-0 z-30 bg-slate-900 min-w-[150px]" />
            {groups.map((g, i) => (
              <th key={i} colSpan={g.count} className="sticky top-0 z-20 bg-slate-700 text-slate-100 text-[11px] font-semibold py-1 border-l border-slate-600">
                {g.category}
              </th>
            ))}
          </tr>
          <tr>
            <th className="sticky left-0 top-[26px] z-30 bg-slate-900 text-white text-left px-3 py-2 min-w-[150px]">MODEL</th>
            {visibleTypes.map(t => (
              <th key={t.id} className="sticky top-[26px] z-20 bg-slate-900 text-white font-semibold px-1.5 py-2 min-w-[72px] max-w-[96px] align-bottom leading-tight border-l border-slate-700">
                {t.name}
                {colourStock && t.has_colours && <span className="block text-[9px] font-normal text-violet-300">by colour</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleModels.map(m => (
            <tr key={m.id}>
              <th className="sticky left-0 z-10 bg-teal-100 text-gray-900 text-left font-medium px-3 py-1.5 border-b border-white whitespace-nowrap">{m.name}</th>
              {visibleTypes.map(t => {
                const cell = stock.get(k(m.id, t.id))
                const split = colourStock && t.has_colours && cell ? colourSplit(cell.qty, colourStock.get(k(m.id, t.id))) : null
                const colourLow = !!split?.some(r => r.min > 0 && r.qty < r.min)
                let cls = 'bg-white text-transparent hover:bg-slate-100'
                let label: string | number = '·'
                if (cell) {
                  label = cell.qty
                  if (cell.qty < cell.min || colourLow) cls = 'bg-red-100 text-red-700 hover:bg-red-200'
                  else if (cell.qty > 0) cls = 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200'
                  else cls = 'bg-gray-50 text-gray-400 hover:bg-gray-100'
                }
                return (
                  <td
                    key={t.id}
                    onClick={() => onSelect(m.id, t.id)}
                    title={
                      split
                        ? `In stock ${cell!.qty}: ${split.filter(r => r.qty !== 0).map(r => `${colourLabel(r.colour)} ${r.qty}`).join(', ') || 'none'}`
                        : cell ? `In stock ${cell.qty} - minimum ${cell.min}` : 'No stock recorded'
                    }
                    className={`text-center font-semibold border-b border-l border-gray-100 py-1.5 cursor-pointer ${cls}`}
                  >
                    {label}
                    {split && split.some(r => r.colour && r.qty > 0) && <span className="ml-0.5 text-[8px] align-top text-violet-500">●</span>}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th className="sticky left-0 bottom-0 z-30 bg-slate-900 text-white text-left px-3 py-2">TOTAL</th>
            {visibleTypes.map(t => (
              <td key={t.id} className="sticky bottom-0 z-20 bg-slate-900 text-white text-center font-bold py-2 border-l border-slate-700">
                {totals.get(t.id) || 0}
              </td>
            ))}
          </tr>
        </tfoot>
      </table>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Popup for one cell
// ---------------------------------------------------------------------------
function CellModal(props: {
  modelId: string; typeId: string; modelLabel: string; typeLabel: string
  cell: StockCell; suppliers: Supplier[]; busy: boolean
  colours: { colour: string; qty: number; min: number }[] | null // null = not a colour part
  colourChoices: string[]
  userNames: Map<string, string>; supplierName: Map<string, string>
  message: { text: string; type: 'success' | 'error' } | null
  onClose: () => void
  onDeduct: (m: string, t: string, qty: number, note: string, colour?: string) => Promise<boolean>
  onSetCount: (m: string, t: string, n: number, note: string, colour?: string) => Promise<boolean>
  onSetMin: (m: string, t: string, min: number, colour?: string) => Promise<boolean>
  onReturn: (m: string, t: string, qty: number, supplierId: string, reason: string, colour?: string) => Promise<boolean>
  onAssign: (m: string, t: string, from: string, to: string, qty: number) => Promise<boolean>
  onPurchase: (m: string, t: string, colour?: string) => void
}) {
  const { modelId, typeId, busy, colours } = props
  // Colour parts: every action works on the chosen colour ('' = No colour)
  const [colour, setColour] = useState(() => colours?.find(r => r.qty > 0)?.colour ?? colours?.[0]?.colour ?? NO_COLOUR)
  const picked = colours?.find(r => r.colour === colour)
  const cell: StockCell = colours
    ? { qty: picked?.qty ?? 0, min: colour ? picked?.min ?? 0 : props.cell.min }
    : props.cell
  const [assignTo, setAssignTo] = useState('')
  const [assignQty, setAssignQty] = useState('')
  const [deductQty, setDeductQty] = useState('')
  const [deductNote, setDeductNote] = useState('')
  const [countVal, setCountVal] = useState('')
  const [minVal, setMinVal] = useState(String(cell.min))
  const [retQty, setRetQty] = useState('1')
  const [retSupplier, setRetSupplier] = useState('')
  const [retReason, setRetReason] = useState('')
  const [section, setSection] = useState<'none' | 'count' | 'return' | 'assign'>('none')
  const [history, setHistory] = useState<any[]>([])

  const loadHistory = useCallback(async () => {
    const { data } = await supabase
      .from('parts_movements')
      .select('*')
      .eq('model_id', modelId)
      .eq('type_id', typeId)
      .order('created_at', { ascending: false })
      .limit(8)
    setHistory(data || [])
  }, [modelId, typeId])

  useEffect(() => { loadHistory() }, [loadHistory, cell.qty, props.cell.qty])

  useEffect(() => { setMinVal(String(cell.min)) }, [cell.min, colour])
  const [newColour, setNewColour] = useState('')
  const chips = colours ? [...colours] : []
  // Colours the model comes in but with no stock yet, so they can be picked
  if (colours) {
    for (const c of props.colourChoices) {
      if (!chips.some(r => r.colour.toLowerCase() === c.toLowerCase())) chips.push({ colour: c, qty: 0, min: 0 })
    }
    if (colour && !chips.some(r => r.colour === colour)) chips.push({ colour, qty: 0, min: 0 })
  }

  const kindLabel: Record<string, string> = {
    purchase: 'Purchase', use: 'Used', adjust: 'Count fix', return_out: 'Sent to supplier', return_in: 'Back in stock',
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={props.onClose}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-6 space-y-5" onClick={e => e.stopPropagation()}>
        <div className="flex justify-between items-start gap-3">
          <div>
            <p className="text-xs text-gray-500">{props.modelLabel}</p>
            <h3 className="text-lg font-bold text-gray-900">{props.typeLabel}</h3>
          </div>
          <button onClick={props.onClose} className="text-gray-400 hover:text-gray-700 text-xl leading-none cursor-pointer" aria-label="Close">×</button>
        </div>

        {props.message && (
          <div className={`p-2.5 rounded-lg text-sm font-medium border ${props.message.type === 'success' ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-red-50 text-red-800 border-red-200'}`}>
            {props.message.text}
          </div>
        )}

        {colours && (
          <div className="space-y-2">
            <p className="text-xs text-gray-500">Total in stock <b className="text-gray-900">{props.cell.qty}</b> · choose the colour to work with:</p>
            <div className="flex flex-wrap gap-1.5">
              {chips.map(r => (
                <button
                  key={r.colour || '-'}
                  onClick={() => setColour(r.colour)}
                  className={`px-2.5 py-1 rounded-full text-xs font-semibold border cursor-pointer ${
                    colour === r.colour ? 'bg-violet-600 text-white border-violet-600'
                    : r.min > 0 && r.qty < r.min ? 'bg-red-50 text-red-700 border-red-200'
                    : r.qty > 0 ? 'bg-white text-gray-800 border-gray-300' : 'bg-gray-50 text-gray-400 border-gray-200'
                  }`}
                >
                  {colourLabel(r.colour)} {r.qty}
                </button>
              ))}
              <form
                onSubmit={e => { e.preventDefault(); if (newColour.trim()) { setColour(newColour.trim()); setNewColour('') } }}
                className="flex"
              >
                <input value={newColour} onChange={e => setNewColour(e.target.value)} placeholder="+ other colour" className="w-28 border border-dashed border-gray-300 rounded-full px-2.5 py-1 text-xs outline-none focus:border-violet-500" />
              </form>
            </div>
          </div>
        )}

        <div className="flex items-end gap-6">
          <div>
            <p className="text-xs text-gray-500">In stock{colours ? ` · ${colourLabel(colour)}` : ''}</p>
            <p className={`text-4xl font-bold ${cell.qty < cell.min ? 'text-red-600' : 'text-gray-900'}`}>{cell.qty}</p>
          </div>
          <div>
            <p className="text-xs text-gray-500">Minimum</p>
            <p className="text-xl font-semibold text-gray-700">{cell.min}</p>
          </div>
          {cell.qty < cell.min && cell.min > 0 && <span className="bg-red-100 text-red-700 text-xs font-semibold px-2 py-1 rounded mb-1">Below minimum</span>}
        </div>

        {/* Deduct */}
        <div className="space-y-2 p-4 rounded-lg bg-red-50/50 border border-red-100">
          <p className="text-sm font-semibold text-gray-800">Deduct (part used)</p>
          <div className="flex flex-wrap gap-2 items-center">
            <button
              disabled={busy || cell.qty < 1}
              onClick={async () => { if (await props.onDeduct(modelId, typeId, 1, deductNote, colour)) setDeductNote('') }}
              className="bg-red-600 hover:bg-red-700 text-white w-12 h-10 rounded-lg text-xl font-bold disabled:opacity-40 cursor-pointer"
              title="Deduct 1"
            >
              −
            </button>
            <span className="text-xs text-gray-500">deducts 1, or type a quantity:</span>
            <input
              type="number" min={1} step={1} value={deductQty}
              onChange={e => setDeductQty(e.target.value)}
              placeholder="Qty"
              className="w-20 border border-gray-300 rounded-lg px-2 py-2 text-sm outline-none focus:ring-2 focus:ring-slate-900"
            />
            <button
              disabled={busy || !deductQty}
              onClick={async () => { if (await props.onDeduct(modelId, typeId, parseInt(deductQty, 10), deductNote, colour)) { setDeductQty(''); setDeductNote('') } }}
              className="bg-slate-900 text-white px-4 py-2 rounded-lg text-sm disabled:opacity-40 cursor-pointer"
            >
              Deduct
            </button>
          </div>
          <input
            value={deductNote} onChange={e => setDeductNote(e.target.value)}
            placeholder="Note (optional) - e.g. technician or job"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-slate-900"
          />
        </div>

        {/* Minimum */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-gray-800">Minimum level{colours ? (colour ? ` for ${colour}` : ' (whole part)') : ''}</span>
          <input
            type="number" min={0} step={1} value={minVal} onChange={e => setMinVal(e.target.value)}
            className="w-20 border border-gray-300 rounded-lg px-2 py-2 text-sm outline-none focus:ring-2 focus:ring-slate-900"
          />
          <button
            disabled={busy || minVal === '' || parseInt(minVal, 10) === cell.min}
            onClick={() => props.onSetMin(modelId, typeId, parseInt(minVal, 10), colour)}
            className="border border-gray-300 text-gray-700 px-3 py-2 rounded-lg text-sm hover:bg-gray-50 disabled:opacity-40 cursor-pointer"
          >
            Save
          </button>
        </div>

        <div className="flex flex-wrap gap-2 text-sm">
          <button onClick={() => props.onPurchase(modelId, typeId, colour)} className="bg-emerald-600 text-white px-3 py-2 rounded-lg cursor-pointer">+ Record purchase</button>
          <button onClick={() => setSection(section === 'return' ? 'none' : 'return')} className="border border-gray-300 text-gray-700 px-3 py-2 rounded-lg hover:bg-gray-50 cursor-pointer">Return to supplier</button>
          <button onClick={() => setSection(section === 'count' ? 'none' : 'count')} className="border border-gray-300 text-gray-700 px-3 py-2 rounded-lg hover:bg-gray-50 cursor-pointer">Fix count</button>
          {colours && (
            <button onClick={() => setSection(section === 'assign' ? 'none' : 'assign')} className="border border-violet-300 text-violet-700 px-3 py-2 rounded-lg hover:bg-violet-50 cursor-pointer">Assign colour</button>
          )}
        </div>

        {section === 'return' && (
          <div className="space-y-2 p-4 rounded-lg bg-amber-50 border border-amber-200">
            <p className="text-sm font-semibold text-gray-800">Return poor-quality / defective parts{colours ? ` - ${colourLabel(colour)}` : ''}</p>
            <div className="flex gap-2">
              <input type="number" min={1} step={1} value={retQty} onChange={e => setRetQty(e.target.value)} className="w-20 border border-gray-300 rounded-lg px-2 py-2 text-sm" />
              <select value={retSupplier} onChange={e => setRetSupplier(e.target.value)} className="flex-1 border border-gray-300 rounded-lg px-2 py-2 text-sm bg-white">
                <option value="">Supplier / shop (optional)</option>
                {props.suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </div>
            <input value={retReason} onChange={e => setRetReason(e.target.value)} placeholder="Reason (required) - e.g. no display, touch not working" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
            <button
              disabled={busy}
              onClick={async () => { if (await props.onReturn(modelId, typeId, parseInt(retQty, 10), retSupplier, retReason, colour)) { setRetReason(''); setSection('none') } }}
              className="bg-amber-600 text-white px-4 py-2 rounded-lg text-sm disabled:opacity-40 cursor-pointer"
            >
              Send back
            </button>
          </div>
        )}

        {section === 'count' && (
          <div className="space-y-2 p-4 rounded-lg bg-slate-50 border">
            <p className="text-sm font-semibold text-gray-800">Fix the count after a physical stock check{colours ? ` - ${colourLabel(colour)}` : ''}</p>
            <div className="flex gap-2">
              <input type="number" min={0} step={1} value={countVal} onChange={e => setCountVal(e.target.value)} placeholder="Counted qty" className="w-32 border border-gray-300 rounded-lg px-2 py-2 text-sm" />
              <button
                disabled={busy || countVal === ''}
                onClick={async () => { if (await props.onSetCount(modelId, typeId, parseInt(countVal, 10), '', colour)) { setCountVal(''); setSection('none') } }}
                className="bg-slate-900 text-white px-4 py-2 rounded-lg text-sm disabled:opacity-40 cursor-pointer"
              >
                Set count
              </button>
            </div>
          </div>
        )}

        {section === 'assign' && colours && (
          <div className="space-y-2 p-4 rounded-lg bg-violet-50 border border-violet-200">
            <p className="text-sm font-semibold text-gray-800">Move pieces from {colourLabel(colour)} to another colour</p>
            <p className="text-xs text-gray-500">The total stays the same. Use it to give existing &quot;No colour&quot; stock its colour, or fix a wrong colour.</p>
            <div className="flex flex-wrap gap-2">
              <input type="number" min={1} step={1} value={assignQty} onChange={e => setAssignQty(e.target.value)} placeholder="Qty" className="w-20 border border-gray-300 rounded-lg px-2 py-2 text-sm" />
              <input list="parts-assign-colours" value={assignTo} onChange={e => setAssignTo(e.target.value)} placeholder="To colour" className="flex-1 min-w-[140px] border border-gray-300 rounded-lg px-2 py-2 text-sm" />
              <datalist id="parts-assign-colours">
                {chips.filter(r => r.colour && r.colour !== colour).map(r => <option key={r.colour} value={r.colour} />)}
              </datalist>
              <button
                disabled={busy || !assignQty || !assignTo.trim()}
                onClick={async () => { if (await props.onAssign(modelId, typeId, colour, assignTo, parseInt(assignQty, 10))) { setAssignQty(''); setAssignTo(''); setSection('none') } }}
                className="bg-violet-600 text-white px-4 py-2 rounded-lg text-sm disabled:opacity-40 cursor-pointer"
              >
                Move
              </button>
            </div>
          </div>
        )}

        {/* Recent history */}
        <div>
          <p className="text-sm font-semibold text-gray-800 mb-1">Recent changes</p>
          {history.length === 0 ? (
            <p className="text-xs text-gray-400">No changes yet.</p>
          ) : (
            <div className="border rounded-lg divide-y text-xs">
              {history.map(h => (
                <div key={h.id} className="flex justify-between gap-2 px-3 py-1.5">
                  <span className="text-gray-500 whitespace-nowrap">{h.movement_date}</span>
                  <span className="flex-1 text-gray-700 truncate" title={h.note || ''}>
                    {kindLabel[h.movement_type] || h.movement_type}{h.colour ? ` · ${h.colour}` : ''}{h.note ? ` - ${h.note}` : ''}
                  </span>
                  <span className={`font-semibold ${h.qty_change > 0 ? 'text-emerald-700' : 'text-red-700'}`}>{h.qty_change > 0 ? '+' : ''}{h.qty_change}</span>
                  <span className="text-gray-400 w-16 text-right">→ {h.balance_after}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}