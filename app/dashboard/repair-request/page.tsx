'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { supabase } from '@/lib/supabase'
import { masterSupabase } from '@/lib/masterSupabase'
import { playSuccess, playError, playWarning } from '@/lib/sounds'
import { repairDeviceFromLookup } from '@/lib/repairDeviceLookup'
import { deletePreviewedPendingRepairs, pendingClearCutoff, PENDING_STATUSES, type PendingRepairItem } from '@/lib/repairPendingClear'
import { servicesForRepeatRepair, type RepairService } from '@/lib/repairWorkflow'
import { fetchTechnicianPending } from '@/lib/repairTechnicianPending'
import RepairCorrections from './RepairCorrections'

// A "placeholder number" is a short numeric tag (e.g. 102, 103) used for a phone
// that has no readable IMEI (dead / no power). Real IMEIs are 15 digits, so a
// plain 1-6 digit number can never be confused with one.
const PLACEHOLDER_RE = /^\d{1,6}$/
const GLASS_SERVICES = ['Opening for glass', 'Closing for glass', 'Clay filling', 'Water tape remove']

type ClearTechnician = { id: string; name: string; is_active: boolean | null }
type ClearPreview = {
  technicians: ClearTechnician[]
  date: string
  cutoff: string
  items: PendingRepairItem[]
}

interface QueueItem {
  id: string
  imei: string
  technicianId: string
  services: RepairService[]
  remarks: string
  status: 'Queued' | 'Processing' | 'Needs choice' | 'Needs model' | 'Saved' | 'Error'
  errorMsg?: string
  time: string
  manualModel?: string
  repeatChoice?: 'reassign' | 'rework'
}

export default function RepairRequestPage() {
  const [technicians, setTechnicians] = useState<any[]>([])
  const [services, setServices] = useState<any[]>([])

  const [loading, setLoading] = useState(true)
  const [fetchError, setFetchError] = useState<string | null>(null)

  const [technicianId, setTechnicianId] = useState('')
  const [serviceSearch, setServiceSearch] = useState('')
  const [selectedServices, setSelectedServices] = useState<any[]>([])
  const [isServiceDropdownOpen, setIsServiceDropdownOpen] = useState(false)
  const [imeiInput, setImeiInput] = useState('')
  
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [scannedItems, setScannedItems] = useState<PendingRepairItem[]>([])
  const [pendingListError, setPendingListError] = useState('')
  const pendingRequestRef = useRef(0)
  const pendingMutationRef = useRef(0)
  const pendingRefreshedSavedIds = useRef(new Set<string>())
  const [pendingListLoading, setPendingListLoading] = useState(false)
  const [pendingRefreshVersion, setPendingRefreshVersion] = useState(0)

  const processingRef = useRef(false)
  const queueRef = useRef<QueueItem[]>([])
  queueRef.current = queue

  const imeiInputRef = useRef<HTMLInputElement>(null)

  // Placeholder-number flow: after a number like 102 is scanned we ask for the model.
  const [pendingPlaceholder, setPendingPlaceholder] = useState<string | null>(null)
  const [placeholderModel, setPlaceholderModel] = useState('')
  const [missingMasterModel, setMissingMasterModel] = useState('')
  const [modelOptions, setModelOptions] = useState<string[]>([])
  const modelInputRef = useRef<HTMLInputElement>(null)
  const missingMasterModelRef = useRef<HTMLInputElement>(null)
  const missingMasterItem = queue.find(item => item.status === 'Needs model')
  const repeatItem = queue.find(item => item.status === 'Needs choice')
  const [repeatChoiceError, setRepeatChoiceError] = useState('')

  // Applied to every IMEI scanned in this batch — e.g. the battery brand
  // used for this whole run of assignments. Not per-IMEI entry.
  const [batchRemarks, setBatchRemarks] = useState('')
  const [isRemoveMode, setIsRemoveMode] = useState(false)
  const [statusMessage, setStatusMessage] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null)
  const [showClearPending, setShowClearPending] = useState(false)
  const [clearTechnicians, setClearTechnicians] = useState<ClearTechnician[]>([])
  const [clearTechIds, setClearTechIds] = useState<string[]>([])
  const [clearDate, setClearDate] = useState('')
  const [clearPreview, setClearPreview] = useState<ClearPreview | null>(null)
  const [clearBusy, setClearBusy] = useState(false)
  const [clearError, setClearError] = useState('')
  const [clearResult, setClearResult] = useState('')
  const [showCorrections, setShowCorrections] = useState(false)

  useEffect(() => {
    fetchInitialData()
  }, [])

  useEffect(() => {
    processQueue()
  }, [queue])

  useEffect(() => {
    if (missingMasterItem && !pendingPlaceholder) missingMasterModelRef.current?.focus()
  }, [missingMasterItem, pendingPlaceholder])

  useEffect(() => {
    if (!statusMessage) return
    if (statusMessage.type === 'error') playError()
    else if (statusMessage.type === 'success') playSuccess()
    else if (statusMessage.type === 'info') playWarning()
  }, [statusMessage])

  async function fetchInitialData() {
    setLoading(true)
    
    const { data: techData, error: techError } = await supabase
      .from('technicians_vendors')
      .select('*')
      .in('type', ['repair', 'vendor'])
      .eq('is_active', true)

    if (techError) {
      setFetchError(techError.message)
    } else {
      setTechnicians(techData || [])
    }

    const { data: servData } = await supabase.from('services').select('*').eq('is_active', true)
    if (servData && servData.length > 0) {
      setServices(servData)
    }

    // Model suggestions for placeholder phones (optional - typing still works if this fails)
    try {
      const { data: opts } = await masterSupabase.rpc('inventory_filter_options')
      if (opts && Array.isArray((opts as any).models)) setModelOptions((opts as any).models)
    } catch {
      /* suggestions are a convenience only */
    }

    setLoading(false)
  }

  const loadTechnicianScannedItems = useCallback(async (techId: string) => {
    const request = ++pendingRequestRef.current
    setPendingListLoading(true)
    try {
      while (request === pendingRequestRef.current) {
        const mutation = pendingMutationRef.current
        const items = await fetchTechnicianPending(supabase, techId, PENDING_STATUSES)
        if (request !== pendingRequestRef.current) return
        if (mutation !== pendingMutationRef.current) continue
        setScannedItems(items)
        setPendingListError('')
        return
      }
    } catch (error) {
      if (request !== pendingRequestRef.current) return
      setScannedItems([])
      setPendingListError(error instanceof Error ? error.message : 'Could not load pending phones.')
    } finally {
      if (request === pendingRequestRef.current) setPendingListLoading(false)
    }
  }, [])

  useEffect(() => {
    pendingRequestRef.current += 1
    setScannedItems([])
    setPendingListError('')
    if (technicianId) {
      void loadTechnicianScannedItems(technicianId)
    } else {
      setPendingListLoading(false)
    }
    return () => { pendingRequestRef.current += 1 }
  }, [technicianId, loadTechnicianScannedItems, pendingRefreshVersion])

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible' && technicianId) {
        void loadTechnicianScannedItems(technicianId)
      }
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [technicianId, loadTechnicianScannedItems])

  const filteredServices = services.filter(s =>
    s.name.toLowerCase().includes(serviceSearch.toLowerCase())
  )

  const handleToggleService = (srv: any) => {
    const exists = selectedServices.some(s => s.id === srv.id)
    if (exists) {
      setSelectedServices(selectedServices.filter(s => s.id !== srv.id))
    } else {
      setSelectedServices([...selectedServices, srv])
    }
    setServiceSearch('')
  }

  async function toggleClearPending() {
    if (showClearPending) {
      setShowClearPending(false)
      setClearPreview(null)
      return
    }
    setShowClearPending(true)
    setClearError('')
    setClearBusy(true)
    try {
      const { data, error } = await supabase.from('technicians_vendors')
        .select('id,name,is_active')
        .in('type', ['repair', 'vendor'])
        .order('name')
      if (error) throw new Error(error.message)
      setClearTechnicians(data || [])
    } catch (e: unknown) {
      setClearError(e instanceof Error ? e.message : 'Could not load technicians.')
    } finally {
      setClearBusy(false)
    }
  }

  async function previewPendingClear() {
    setClearError('')
    setClearResult('')
    setClearPreview(null)
    setClearBusy(true)
    try {
      if (clearTechIds.length === 0) throw new Error('Select at least one technician.')
      const cutoff = pendingClearCutoff(clearDate)
      const { data: glassServices, error: serviceError } = await supabase
        .from('services').select('id').in('name', GLASS_SERVICES)
      if (serviceError) throw new Error(`Could not check Glass services: ${serviceError.message}`)
      const glassIds = new Set((glassServices || []).map(service => service.id))
      const items: PendingRepairItem[] = []
      let after: string | null = null
      while (true) {
        let query = supabase.from('repair_request_items')
          .select('id,imei,model,created_at,technician_id,service_ids')
          .in('technician_id', clearTechIds)
          .is('received_at', null)
          .or(PENDING_STATUSES)
          .lt('created_at', cutoff)
          .order('id')
          .limit(500)
        if (after) query = query.gt('id', after)
        const { data, error } = await query
        if (error) throw new Error(`Could not load pending phones: ${error.message}`)
        const page: PendingRepairItem[] = data || []
        items.push(...page.filter(item => !(item.service_ids || []).some(id => glassIds.has(id))))
        if (page.length < 500) break
        after = page[page.length - 1].id
      }
      setClearPreview({
        technicians: clearTechnicians.filter(tech => clearTechIds.includes(tech.id)),
        date: clearDate,
        cutoff,
        items,
      })
    } catch (e: unknown) {
      setClearError(e instanceof Error ? e.message : 'Could not preview pending phones.')
    } finally {
      setClearBusy(false)
    }
  }

  async function deletePendingPreview() {
    if (!clearPreview || clearPreview.items.length === 0) return
    const names = clearPreview.technicians.map(tech => tech.name).join(', ')
    if (!window.confirm(`Permanently delete ${clearPreview.items.length} pending repair request(s) for ${names}, through ${clearPreview.date} (Dubai time)? This can change historical reports and cannot be undone.`)) return

    setClearBusy(true)
    setClearError('')
    setClearResult('')
    const deletedIds = new Set<string>()
    try {
      await deletePreviewedPendingRepairs(supabase, clearPreview.items, clearPreview.cutoff, deletedIds)
      setClearResult(`Permanently deleted ${deletedIds.size} pending repair request(s).`)
    } catch (e: unknown) {
      setClearError(`${e instanceof Error ? e.message : 'Could not delete pending phones.'} Confirmed deleted: ${deletedIds.size}. Some updates may have completed; preview again.`)
    } finally {
      if (deletedIds.size > 0) pendingMutationRef.current += 1
      setScannedItems(prev => prev.filter(item => !deletedIds.has(item.id)))
      const deletedPhones = new Set(clearPreview.items.filter(item => deletedIds.has(item.id)).map(item => JSON.stringify([item.technician_id, item.imei])))
      setQueue(prev => prev.filter(item => item.status !== 'Saved' || !deletedPhones.has(JSON.stringify([item.technicianId, item.imei]))))
      setClearPreview(null)
      setClearBusy(false)
    }
  }

  async function handleScanSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!imeiInput.trim()) return
    if (!technicianId) {
      alert('Please select a technician first.')
      return
    }

    const cleanImei = imeiInput.trim()
    setStatusMessage(null)

    if (isRemoveMode) {
      setImeiInput('')
      const { data: existingMatch, error: matchError } = await supabase
        .from('repair_request_items')
        .select('id')
        .eq('technician_id', technicianId)
        .eq('imei', cleanImei)
        .eq('current_status', 'Assigned')
        .maybeSingle()

      if (matchError || !existingMatch) {
        setStatusMessage({ text: 'IMEI is not currently assigned to this technician.', type: 'error' })
        return
      }

      const { error: deleteError } = await supabase
        .from('repair_request_items')
        .delete()
        .eq('id', existingMatch.id)

      if (deleteError) {
        setStatusMessage({ text: `Error removing IMEI: ${deleteError.message}`, type: 'error' })
        return
      }

      pendingMutationRef.current += 1
      setScannedItems(prev => prev.filter(item => item.id !== existingMatch.id))
      setStatusMessage({ text: 'IMEI removed from technician assignment', type: 'success' })
      return
    }

    if (selectedServices.length === 0) {
      alert('Please select at least one service before scanning.')
      return
    }

    const alreadyInQueue = queueRef.current.some(q => q.imei === cleanImei && (q.status === 'Queued' || q.status === 'Processing' || q.status === 'Needs model' || q.status === 'Needs choice'))

    if (alreadyInQueue) {
      setStatusMessage({ text: `⚠️ IMEI ${cleanImei} is already queued.`, type: 'info' })
      setImeiInput('')
      if (imeiInputRef.current) imeiInputRef.current.focus()
      return
    }

    // Placeholder number (no IMEI / no power): ask for the model before queuing.
    if (PLACEHOLDER_RE.test(cleanImei)) {
      setImeiInput('')
      setPlaceholderModel('')
      setPendingPlaceholder(cleanImei)
      setTimeout(() => modelInputRef.current?.focus(), 0)
      return
    }

    queueItem(cleanImei)
  }

  function queueItem(imei: string, model?: string) {
    const newQueueItem: QueueItem = {
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
      imei,
      technicianId: technicianId,
      services: [...selectedServices],
      remarks: batchRemarks.trim(),
      status: 'Queued',
      time: new Date().toLocaleTimeString(),
      manualModel: model
    }

    setQueue(prev => [newQueueItem, ...prev])
    setImeiInput('')
    if (imeiInputRef.current) {
      imeiInputRef.current.focus()
    }
  }

  function handleModelSubmit(e: React.FormEvent) {
    e.preventDefault()
    const model = placeholderModel.trim()
    if (!pendingPlaceholder || !model) return
    queueItem(pendingPlaceholder, model)
    setPendingPlaceholder(null)
    setPlaceholderModel('')
    setTimeout(() => imeiInputRef.current?.focus(), 0)
  }

  function cancelPlaceholder() {
    setPendingPlaceholder(null)
    setPlaceholderModel('')
    setTimeout(() => imeiInputRef.current?.focus(), 0)
  }

  function handleMissingMasterModelSubmit(e: React.FormEvent) {
    e.preventDefault()
    const model = missingMasterModel.trim()
    if (!missingMasterItem || !model) return
    setQueue(prev => prev.map(item => item.id === missingMasterItem.id
      ? { ...item, manualModel: model, status: 'Queued' }
      : item))
    setMissingMasterModel('')
    setTimeout(() => imeiInputRef.current?.focus(), 0)
  }

  function cancelMissingMasterModel() {
    if (!missingMasterItem) return
    setQueue(prev => prev.map(item => item.id === missingMasterItem.id
      ? { ...item, status: 'Error', errorMsg: 'Model is required to save an IMEI missing from Master Data.' }
      : item))
    setMissingMasterModel('')
    setTimeout(() => imeiInputRef.current?.focus(), 0)
  }

  function chooseRepeatRepair(choice: 'reassign' | 'rework') {
    if (!repeatItem) return
    try {
      const chosenServices = servicesForRepeatRepair(repeatItem.services, services, choice)
      setQueue(prev => prev.map(item => item.id === repeatItem.id
        ? { ...item, services: chosenServices, repeatChoice: choice, status: 'Queued' }
        : item))
      setRepeatChoiceError('')
      setTimeout(() => imeiInputRef.current?.focus(), 0)
    } catch (error) {
      setRepeatChoiceError(error instanceof Error ? error.message : 'Could not select services.')
    }
  }

  function cancelRepeatRepair() {
    if (!repeatItem) return
    setQueue(prev => prev.map(item => item.id === repeatItem.id
      ? { ...item, status: 'Error', errorMsg: 'Assignment cancelled.' }
      : item))
    setRepeatChoiceError('')
    setTimeout(() => imeiInputRef.current?.focus(), 0)
  }

  async function processQueue() {
    if (processingRef.current || queueRef.current.some(item => item.status === 'Needs model' || item.status === 'Needs choice')) return
    
    const nextItem = queueRef.current.find(q => q.status === 'Queued')
    if (!nextItem) return

    processingRef.current = true

    setQueue(prev => prev.map(q => q.id === nextItem.id ? { ...q, status: 'Processing' } : q))

    try {
      const { data: activeCheck, error: activeErr } = await supabase
        .from('repair_request_items')
        .select('id')
        .eq('imei', nextItem.imei)
        .ilike('current_status', 'Assigned')
        .maybeSingle()

      if (activeErr) {
        throw new Error(activeErr.message)
      }

      if (activeCheck) {
        throw new Error('IMEI is currently active (Assigned) in another repair flow.')
      }

      if (!PLACEHOLDER_RE.test(nextItem.imei) && !nextItem.repeatChoice) {
        const { data: previousRepair, error: previousError } = await supabase
          .from('repair_request_items')
          .select('id')
          .eq('imei', nextItem.imei)
          .eq('technician_id', nextItem.technicianId)
          .or('current_status.ilike.Repaired,current_status.ilike.Reworked')
          .limit(1)

        if (previousError) throw new Error(`Could not check previous repairs: ${previousError.message}`)
        if (previousRepair && previousRepair.length > 0) {
          setQueue(prev => prev.map(item => item.id === nextItem.id ? { ...item, status: 'Needs choice' } : item))
          return
        }
      }

      let device: { model: string | null; gb: string | null; color: string | null }
      if (nextItem.manualModel) {
        device = { model: nextItem.manualModel, gb: '', color: '' }
      } else {
        const res = await fetch(`/api/device?imei=${nextItem.imei}`)
        const apiResult = repairDeviceFromLookup(res.status, await res.json())

        if (!apiResult) {
          setQueue(prev => prev.map(item => item.id === nextItem.id ? { ...item, status: 'Needs model' } : item))
          return
        }
        device = apiResult
      }

      const serviceIdsArray = nextItem.services.map(s => s.id)
      const { data: { user } } = await supabase.auth.getUser()

      const { data: insertedItem, error: itemError } = await supabase
        .from('repair_request_items')
        .insert({
          technician_id: nextItem.technicianId,
          service_ids: serviceIdsArray,
          imei: nextItem.imei,
          model: device.model,
          storage_gb: device.gb,
          color: device.color,
          current_status: 'Assigned',
          assigned_by: user ? user.id : null,
          remarks: nextItem.remarks || null
        })
        .select()
        .single()

      if (itemError) {
        throw new Error(itemError.message)
      }

      pendingMutationRef.current += 1

      await supabase.from('imei_assignments').insert({
        repair_request_item_id: insertedItem.id,
        technician_id: nextItem.technicianId
      })

      await supabase.from('imei_lifecycle_events').insert({
        repair_request_item_id: insertedItem.id,
        technician_id: nextItem.technicianId,
        event_type: 'Assigned',
        event_date: new Date().toISOString().split('T')[0]
      })

      setQueue(prev => prev.map(q => q.id === nextItem.id ? { ...q, status: 'Saved' } : q))
      
    } catch (err: any) {
      console.error('Queue item processing error:', err)
      setQueue(prev => prev.map(q => q.id === nextItem.id ? { ...q, status: 'Error', errorMsg: err.message || 'Processing failed' } : q))
    } finally {
      processingRef.current = false
      setTimeout(() => processQueue(), 50)
    }
  }

  function handleRetryItem(item: QueueItem) {
    setQueue(prev => prev.map(q => q.id === item.id ? { ...q, status: 'Queued', errorMsg: undefined } : q))
  }

  useEffect(() => {
    const newSaved = queue.filter(item => item.status === 'Saved' && !pendingRefreshedSavedIds.current.has(item.id))
    for (const item of newSaved) pendingRefreshedSavedIds.current.add(item.id)
    if (technicianId && newSaved.some(item => item.technicianId === technicianId)) void loadTechnicianScannedItems(technicianId)
  }, [queue, technicianId, loadTechnicianScannedItems])

  if (loading) {
    return <div className="p-8 text-center text-sm text-gray-500">Loading Technician Repair Hub...</div>
  }

  return (
    <div className="max-w-4xl mx-auto space-y-6 p-6">
      <div className="bg-white p-6 rounded-lg shadow-sm border flex flex-wrap justify-between items-start gap-4">
        <div>
          <h2 className="text-xl font-bold text-gray-800">Technician Repair Scanning Hub</h2>
          <p className="text-sm text-gray-500 mt-1">Select a technician, pick services, and scan IMEIs continuously grouped by technician.</p>
        </div>
        <button
          type="button"
          onClick={() => setShowCorrections(prev => !prev)}
          aria-expanded={showCorrections}
          className="ml-auto shrink-0 px-2 py-1 border rounded text-xs text-gray-600 hover:bg-gray-50"
        >
          {showCorrections ? 'Close corrections' : 'Tech Transfer / Service Change'}
        </button>
        <button
          type="button"
          onClick={toggleClearPending}
          disabled={clearBusy}
          aria-expanded={showClearPending}
          aria-controls="clear-pending-controls"
          className="ml-auto shrink-0 px-2 py-1 border rounded text-xs text-gray-600 hover:bg-gray-50 disabled:opacity-50"
        >
          {showClearPending ? 'Close pending controls' : 'Manage pending'}
        </button>
      </div>

      {fetchError && (
        <div className="bg-red-50 text-red-600 p-4 rounded-lg border text-sm">
          Database Error: {fetchError}
        </div>
      )}

      {showCorrections && <RepairCorrections technicians={technicians} services={services} onSaved={() => {
        pendingMutationRef.current += 1
        setPendingRefreshVersion(prev => prev + 1)
      }} />}

      {showClearPending && (
        <div id="clear-pending-controls" className="bg-white p-4 rounded-lg shadow-sm border space-y-3">
            <p className="text-xs text-gray-600">
              Select technicians and a date to preview pending repair requests through that Dubai date. Received phones and Glass services are excluded. Deletion is permanent and can change historical reports.
            </p>
            <div className="max-h-40 overflow-y-auto border rounded-lg p-2 grid grid-cols-1 sm:grid-cols-2 gap-1">
              {clearTechnicians.map(tech => (
                <label key={tech.id} className="flex items-center gap-2 text-sm text-gray-800">
                  <input
                    type="checkbox"
                    checked={clearTechIds.includes(tech.id)}
                    disabled={clearBusy}
                    onChange={e => {
                      const checked = e.target.checked
                      setClearTechIds(prev => checked ? [...prev, tech.id] : prev.filter(id => id !== tech.id))
                      setClearPreview(null)
                      setClearResult('')
                    }}
                  />
                  {tech.name}{tech.is_active === false ? ' (inactive)' : ''}
                </label>
              ))}
              {!clearBusy && clearTechnicians.length === 0 && <p className="text-sm text-gray-500">No technicians loaded.</p>}
            </div>
            <div className="flex items-end gap-3 flex-wrap">
              <label className="text-sm text-gray-700">
                <span className="block font-medium mb-1">Through date (Dubai)</span>
                <input type="date" value={clearDate} disabled={clearBusy} onChange={e => {
                  setClearDate(e.target.value)
                  setClearPreview(null)
                  setClearResult('')
                }} className="border rounded-lg px-3 py-2" />
              </label>
              <button type="button" onClick={previewPendingClear} disabled={clearBusy || !clearDate || clearTechIds.length === 0} className="px-4 py-2 border rounded-lg text-sm font-semibold hover:bg-gray-50 disabled:opacity-50">
                {clearBusy ? 'Working...' : 'Preview pending phones'}
              </button>
            </div>
            {clearError && <p role="alert" className="text-sm text-red-700">{clearError}</p>}
            {clearResult && <p role="status" className="text-sm text-green-700">{clearResult}</p>}
            {clearPreview && (
              <div className="space-y-2 border-t pt-3">
                <p className="text-sm font-semibold text-gray-900">
                  {clearPreview.items.length} pending phone(s) through {clearPreview.date}: {clearPreview.technicians.map(tech => tech.name).join(', ')}
                </p>
                {clearPreview.items.length > 0 && (
                  <>
                    <div className="max-h-48 overflow-auto border rounded-lg">
                      <table className="w-full text-xs text-left">
                        <thead className="bg-gray-50"><tr><th className="p-2">Technician</th><th className="p-2">IMEI / number</th><th className="p-2">Model</th><th className="p-2">Assigned (Dubai)</th></tr></thead>
                        <tbody>
                          {clearPreview.items.map(item => (
                            <tr key={item.id} className="border-t">
                              <td className="p-2">{clearPreview.technicians.find(tech => tech.id === item.technician_id)?.name}</td>
                              <td className="p-2 font-mono">{item.imei}</td>
                              <td className="p-2">{item.model || '—'}</td>
                              <td className="p-2">{new Date(item.created_at).toLocaleString('en-GB', { timeZone: 'Asia/Dubai' })}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <button type="button" onClick={deletePendingPreview} disabled={clearBusy} className="px-4 py-2 bg-red-700 text-white rounded-lg text-sm font-bold disabled:opacity-50">
                      Permanently delete previewed phones
                    </button>
                  </>
                )}
              </div>
            )}
        </div>
      )}

      <div className={`bg-white p-6 rounded-lg shadow-sm border grid grid-cols-1 md:grid-cols-2 gap-6 transition-opacity ${isRemoveMode ? 'opacity-50 pointer-events-none' : ''}`}>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Select Technician / Vendor</label>
          <select
            className="w-full bg-white text-gray-900 border border-gray-300 p-3 rounded-lg focus:ring-2 focus:ring-slate-900 outline-none"
            value={technicianId}
            onChange={(e) => setTechnicianId(e.target.value)}
          >
            <option value="" className="text-gray-400">-- Choose Technician --</option>
            {technicians.map((tech) => (
              <option key={tech.id} value={tech.id} className="text-gray-900">
                {tech.name} ({tech.type})
              </option>
            ))}
          </select>
        </div>

        <div className="relative">
          <label className="block text-sm font-medium text-gray-700 mb-1">Select Active Services (Multi)</label>
          <div
            className="w-full bg-white border border-gray-300 p-3 rounded-lg flex items-center justify-between cursor-pointer focus-within:ring-2 focus-within:ring-slate-900"
            onClick={() => setIsServiceDropdownOpen(true)}
          >
            <input
              type="text"
              placeholder="Search services to include..."
              value={serviceSearch}
              onChange={(e) => {
                setServiceSearch(e.target.value)
                setIsServiceDropdownOpen(true)
              }}
              className="w-full bg-transparent text-gray-900 placeholder:text-gray-400 outline-none"
            />
            <span className="text-gray-400 text-xs">▼</span>
          </div>

          {isServiceDropdownOpen && (
            <>
              <div
                className="fixed inset-0 z-10"
                onClick={() => setIsServiceDropdownOpen(false)}
              />
              <div className="absolute z-20 mt-1 w-full bg-white border border-gray-200 rounded-lg shadow-lg max-h-60 overflow-y-auto">
                {filteredServices.length === 0 ? (
                  <div className="p-3 text-sm text-gray-500">No services found</div>
                ) : (
                  filteredServices.map((srv) => {
                    const isChecked = selectedServices.some(s => s.id === srv.id)
                    return (
                      <div
                        key={srv.id}
                        onClick={() => handleToggleService(srv)}
                        className={`p-3 cursor-pointer text-sm flex justify-between items-center border-b last:border-none ${
                          isChecked ? 'bg-slate-100 text-slate-900 font-medium' : 'hover:bg-slate-50 text-gray-800'
                        }`}
                      >
                        <span>{srv.name}</span>
                        <span>{isChecked ? '☑' : '☐'}</span>
                      </div>
                    )
                  })
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {!isRemoveMode && selectedServices.length > 0 && (
        <div className="bg-white p-4 rounded-lg shadow-sm border space-y-3">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Remarks / Brand (optional) — applied to every IMEI scanned in this batch</label>
            <input
              type="text"
              value={batchRemarks}
              onChange={(e) => setBatchRemarks(e.target.value)}
              placeholder="e.g. battery brand, parts note..."
              className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-2 focus:ring-slate-900 outline-none"
            />
          </div>
          <label className="block text-sm font-medium text-gray-700">Services applied to incoming IMEI scans ({selectedServices.length}):</label>
          <div className="flex flex-wrap gap-2">
            {selectedServices.map((srv) => (
              <span
                key={srv.id}
                className="bg-slate-900 text-white px-3 py-1 rounded-lg text-xs font-semibold flex items-center space-x-2"
              >
                <span>{srv.name}</span>
                <button
                  type="button"
                  onClick={() => handleToggleService(srv)}
                  className="ml-1 text-red-300 hover:text-white font-bold cursor-pointer"
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      <div className={`bg-white p-6 rounded-lg shadow-sm border transition-all ${isRemoveMode ? 'border-red-300 bg-red-50/20' : ''}`}>
        <div className="flex flex-wrap justify-between items-center gap-4 mb-4">
          <div className="flex items-center space-x-2">
            {isRemoveMode && (
              <span className="bg-red-600 text-white text-[11px] px-2.5 py-0.5 rounded font-bold uppercase tracking-wide animate-pulse">
                REMOVE MODE ACTIVE
              </span>
            )}
          </div>
          <div className="flex items-center space-x-3">
            <span className="text-xs font-medium text-gray-700">Remove Assigned IMEI</span>
            <button
              type="button"
              onClick={() => {
                setIsRemoveMode(!isRemoveMode)
                setStatusMessage(null)
              }}
              className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer ${
                isRemoveMode ? 'bg-red-600' : 'bg-gray-300'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  isRemoveMode ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
        </div>

        {statusMessage && (
          <div className={`p-3 mb-4 rounded-lg text-sm font-medium border ${
            statusMessage.type === 'success' ? 'bg-emerald-50 text-emerald-800 border-emerald-200' :
            statusMessage.type === 'error' ? 'bg-red-50 text-red-800 border-red-200' : 'bg-blue-50 text-blue-800 border-blue-200'
          }`}>
            {statusMessage.text}
          </div>
        )}

        {pendingPlaceholder && (
          <form onSubmit={handleModelSubmit} className="mb-4 p-4 rounded-lg border border-amber-300 bg-amber-50 space-y-3">
            <p className="text-sm font-medium text-amber-900">
              Number <span className="font-mono font-bold">{pendingPlaceholder}</span> is not an IMEI (no Master Data record). Enter the phone model to assign it.
            </p>
            <div className="flex gap-2">
              <input
                ref={modelInputRef}
                list="placeholder-models"
                type="text"
                value={placeholderModel}
                onChange={(e) => setPlaceholderModel(e.target.value)}
                placeholder="e.g. iPhone 13 Pro — press Enter"
                className="flex-1 bg-white text-gray-900 placeholder:text-gray-400 border border-gray-300 p-2.5 rounded-lg text-sm focus:ring-2 focus:ring-slate-900 outline-none"
              />
              <datalist id="placeholder-models">
                {modelOptions.map(m => <option key={m} value={m} />)}
              </datalist>
              <button type="submit" disabled={!placeholderModel.trim()} className="bg-slate-900 text-white px-4 rounded-lg text-sm disabled:opacity-40 cursor-pointer">Assign</button>
              <button type="button" onClick={cancelPlaceholder} className="border border-gray-300 text-gray-700 px-4 rounded-lg text-sm cursor-pointer">Cancel</button>
            </div>
          </form>
        )}

        {!pendingPlaceholder && missingMasterItem && (
          <form onSubmit={handleMissingMasterModelSubmit} className="mb-4 p-4 rounded-lg border border-amber-300 bg-amber-50 space-y-3">
            <p className="text-sm font-medium text-amber-900">
              IMEI <span className="font-mono font-bold">{missingMasterItem.imei}</span> was not found in Master Data. Enter the phone model to assign it.
            </p>
            <div className="flex gap-2">
              <input
                ref={missingMasterModelRef}
                list="missing-master-models"
                type="text"
                value={missingMasterModel}
                onChange={e => setMissingMasterModel(e.target.value)}
                placeholder="e.g. iPhone 13 Pro — press Enter"
                className="flex-1 bg-white text-gray-900 placeholder:text-gray-400 border border-gray-300 p-2.5 rounded-lg text-sm focus:ring-2 focus:ring-slate-900 outline-none"
              />
              <datalist id="missing-master-models">
                {modelOptions.map(m => <option key={m} value={m} />)}
              </datalist>
              <button type="submit" disabled={!missingMasterModel.trim()} className="bg-slate-900 text-white px-4 rounded-lg text-sm disabled:opacity-40 cursor-pointer">Assign</button>
              <button type="button" onClick={cancelMissingMasterModel} className="border border-gray-300 text-gray-700 px-4 rounded-lg text-sm cursor-pointer">Cancel</button>
            </div>
          </form>
        )}

        {!pendingPlaceholder && !missingMasterItem && repeatItem && (
          <div role="group" aria-label="Previous repair choice" className="mb-4 p-4 rounded-lg border border-amber-300 bg-amber-50 space-y-3">
            <p className="text-sm font-medium text-amber-900">
              IMEI <span className="font-mono font-bold">{repeatItem.imei}</span> was previously repaired by {technicians.find(tech => tech.id === repeatItem.technicianId)?.name || 'this technician'}. Choose how to assign it.
            </p>
            <p className="text-xs text-amber-800">Reassign uses the selected services without Rework. Rework adds the Rework service to this phone only.</p>
            {repeatChoiceError && <p role="alert" className="text-sm text-red-700">{repeatChoiceError}</p>}
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => chooseRepeatRepair('reassign')} className="bg-slate-900 text-white px-4 py-2 rounded-lg text-sm">Reassign</button>
              <button type="button" onClick={() => chooseRepeatRepair('rework')} className="bg-amber-700 text-white px-4 py-2 rounded-lg text-sm">Rework</button>
              <button type="button" onClick={cancelRepeatRepair} className="border border-gray-300 text-gray-700 px-4 py-2 rounded-lg text-sm">Cancel</button>
            </div>
          </div>
        )}

        <form onSubmit={handleScanSubmit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              {isRemoveMode ? 'Scan IMEI to Remove from Technician' : 'Scan or Type IMEI (Continuous High-Speed Mode)'}
            </label>
            <input
              ref={imeiInputRef}
              autoFocus
              type="text"
              placeholder={isRemoveMode ? 'Scan IMEI to remove...' : 'Scan barcode or type IMEI and press enter...'}
              value={imeiInput}
              onChange={(e) => setImeiInput(e.target.value)}
              disabled={!!pendingPlaceholder || !!missingMasterItem || !!repeatItem || (!isRemoveMode && (!technicianId || selectedServices.length === 0))}
              className={`w-full bg-white text-gray-900 placeholder:text-gray-400 border p-3 rounded-lg focus:ring-2 outline-none font-mono disabled:bg-gray-100 disabled:cursor-not-allowed ${
                isRemoveMode ? 'border-red-300 focus:ring-red-600' : 'border-gray-300 focus:ring-slate-900'
              }`}
            />
            {!isRemoveMode && !technicianId && <p className="text-xs text-amber-600 mt-1">⚠️ Please select a technician above before scanning.</p>}
            {!isRemoveMode && technicianId && selectedServices.length === 0 && <p className="text-xs text-amber-600 mt-1">⚠️ Please select at least one service above before scanning.</p>}
          </div>
        </form>

        {queue.length > 0 && (
          <div className="mt-6">
            <div className="flex justify-between items-center mb-3">
              <h3 className="font-semibold text-gray-800">Background Scan Processing Queue</h3>
              <span className="bg-amber-600 text-white text-xs px-3 py-1 rounded-full font-bold font-mono">
                Queue Total: {queue.length} ({queue.filter(q => q.status === 'Saved').length} Saved)
              </span>
            </div>
            <div className="border rounded-lg overflow-hidden max-h-56 overflow-y-auto mb-6 bg-slate-50/50">
              <table className="w-full text-left text-sm">
                <thead className="bg-gray-100 border-b sticky top-0">
                  <tr>
                    <th className="p-2.5 font-medium text-gray-600">IMEI</th>
                    <th className="p-2.5 font-medium text-gray-600">Status</th>
                    <th className="p-2.5 font-medium text-gray-600">Details / Error</th>
                    <th className="p-2.5 font-medium text-gray-600">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y font-mono text-xs">
                  {queue.map((item) => (
                    <tr key={item.id} className="bg-white hover:bg-gray-50">
                      <td className="p-2.5 font-bold text-gray-900">{item.imei}</td>
                      <td className="p-2.5">
                        {item.status === 'Queued' && <span className="bg-gray-200 text-gray-800 px-2 py-0.5 rounded font-sans font-semibold">Queued</span>}
                        {item.status === 'Processing' && <span className="bg-blue-100 text-blue-800 px-2 py-0.5 rounded font-sans font-semibold animate-pulse">Processing...</span>}
                        {item.status === 'Needs choice' && <span className="bg-amber-100 text-amber-800 px-2 py-0.5 rounded font-sans font-semibold">Needs choice</span>}
                        {item.status === 'Needs model' && <span className="bg-amber-100 text-amber-800 px-2 py-0.5 rounded font-sans font-semibold">Needs model</span>}
                        {item.status === 'Saved' && <span className="bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded font-sans font-semibold">Saved ✓</span>}
                        {item.status === 'Error' && <span className="bg-red-100 text-red-800 px-2 py-0.5 rounded font-sans font-semibold">Error ✕</span>}
                      </td>
                      <td className="p-2.5 font-sans text-gray-600">
                        {item.status === 'Error' ? (
                          <div className="flex items-center space-x-2">
                            <span className="text-red-600 font-medium">{item.errorMsg}</span>
                            <button
                              onClick={() => handleRetryItem(item)}
                              className="bg-slate-900 text-white px-2 py-0.5 rounded text-[10px] cursor-pointer"
                            >
                              Retry
                            </button>
                          </div>
                        ) : (
                          `${item.services.length} service(s) attached`
                        )}
                      </td>
                      <td className="p-2.5 text-gray-400 font-sans">{item.time}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div className="mt-6">
          <div className="flex justify-between items-center mb-3">
            <h3 className="font-semibold text-gray-800">Pending IMEIs for this Technician</h3>
            <span className="bg-slate-900 text-white text-xs px-3 py-1 rounded-full font-bold font-mono">
              Total Pending: {pendingListLoading || pendingListError ? '—' : scannedItems.length}
            </span>
          </div>
          <div className="border rounded-lg overflow-hidden">
            {pendingListError ? (
              <p role="alert" className="p-6 text-center text-sm text-red-700">Could not load pending phones: {pendingListError}</p>
            ) : pendingListLoading ? (
              <p className="p-6 text-center text-sm text-gray-500">Loading pending IMEIs...</p>
            ) : scannedItems.length === 0 ? (
              <p className="p-6 text-center text-sm text-gray-400">No pending IMEIs for this technician.</p>
            ) : (
              <table className="w-full text-left text-sm">
                <thead className="bg-gray-50 border-b">
                  <tr>
                    <th className="p-3 font-medium text-gray-600">#</th>
                    <th className="p-3 font-medium text-gray-600">IMEI</th>
                    <th className="p-3 font-medium text-gray-600">Assigned Services Bundle</th>
                    <th className="p-3 font-medium text-gray-600">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y font-mono">
                  {scannedItems.map((item, idx) => (
                    <tr key={item.id} className="hover:bg-gray-50">
                      <td className="p-3 text-gray-500">{scannedItems.length - idx}</td>
                      <td className="p-3 font-bold text-gray-900">{item.imei}</td>
                      <td className="p-3 font-sans">
                        <div className="flex flex-wrap gap-1">
                          {(item.service_ids || []).map((id, i) => (
                            <span key={i} className="bg-slate-100 text-slate-800 px-2 py-0.5 rounded text-xs font-semibold">
                              {services.find(service => service.id === id)?.name || 'Unknown Service'}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="p-3 text-gray-500 font-sans text-xs">{new Date(item.created_at).toLocaleTimeString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}