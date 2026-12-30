'use client'

import { useState, useRef, useEffect } from 'react'
import { supabase } from '@/lib/supabase'
import { playSuccess, playError, playWarning } from '@/lib/sounds'
import { glassScanDecision } from '@/lib/glassDuplicateCheck'
import { repairReceiveStatus, resolveRepairServiceNames } from '@/lib/repairWorkflow'

// Short numeric tag (e.g. 102) used at assignment for a phone with no readable
// IMEI. Real IMEIs are 15 digits, so the two can never be confused.
const PLACEHOLDER_RE = /^\d{1,6}$/

const GLASS_SERVICES = [
  { name: 'Opening for glass', statusMapping: 'Open' },
  { name: 'Closing for glass', statusMapping: 'Closed' },
  { name: 'Clay filling', statusMapping: 'Clay Done' },
  { name: 'Water tape remove', statusMapping: 'Water Tape Remove Done' },
]
const GLASS_STATUSES = ['Closed', 'Open', 'Clay Done', 'Water Tape Remove Done']

interface QueueItem {
  id: string
  imei: string
  mode: 'receive' | 'reject'
  rejectionReason: string | null
  status: 'Queued' | 'Processing' | 'Success' | 'Error'
  errorMsg?: string
  time: string
  forDate: string
  itemId?: string
  details?: {
    referenceNo?: string
    technician?: string
    services?: string[]
    computedStatus?: string
  }
}

export default function RepairReceivePage() {
  const [teamMode, setTeamMode] = useState<'repair' | 'glass'>('repair')
  const [mode, setMode] = useState<'receive' | 'reject'>('receive')
  const [replaceRejectedPlaceholder, setReplaceRejectedPlaceholder] = useState(false)
  const [imeiInput, setImeiInput] = useState('')
  const [rejectionReason, setRejectionReason] = useState('')
  
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [recentProcessed, setRecentProcessed] = useState<any[]>([])
  const [glassTechnicians, setGlassTechnicians] = useState<any[]>([])
  const [glassTechnicianId, setGlassTechnicianId] = useState('')
  const [glassServices, setGlassServices] = useState<any[]>([])
  const [glassServiceId, setGlassServiceId] = useState('')
  const [glassStatus, setGlassStatus] = useState(GLASS_STATUSES[0])
  const [glassRemoveMode, setGlassRemoveMode] = useState(false)
  const [glassLiveCount, setGlassLiveCount] = useState<number | null>(null)
  const glassScanQueueRef = useRef<string[]>([])
  const glassScanningRef = useRef(false)

  // "Receiving for" lets you catch up on a day you didn't finish scanning,
  // without it silently falling into whichever day you happen to scan on.
  // Only days that are NOT fully locked are offered — a locked day can never
  // be chosen here.
  const [receivingDate, setReceivingDate] = useState<string>('')
  const [openDates, setOpenDates] = useState<string[]>([])

  const processingRef = useRef(false)
  const queueRef = useRef<QueueItem[]>([])
  queueRef.current = queue

  const inputRef = useRef<HTMLInputElement>(null)

  // Placeholder flow: a number like 102 was entered -> ask for the real IMEI.
  const [pendingReplace, setPendingReplace] = useState<{ number: string; itemId: string; model: string | null; remarks: string | null } | null>(null)
  const [replaceInput, setReplaceInput] = useState('')
  const [replaceError, setReplaceError] = useState('')
  const [replaceBusy, setReplaceBusy] = useState(false)
  const replaceInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    fetchServices()
    fetchOpenDates()
    fetchGlassTechnicians()
  }, [])

  useEffect(() => {
    if (teamMode !== 'glass' || !glassTechnicianId || glassServices.length === 0) {
      setGlassLiveCount(null)
      return
    }
    let cancelled = false
    async function loadGlassCount() {
      const day = getDubaiDateStr()
      const start = new Date(`${day}T00:00:00+04:00`).toISOString()
      const end = new Date(`${day}T00:00:00+04:00`)
      end.setDate(end.getDate() + 1)
      const glassIds = new Set(glassServices.map(s => s.id))
      let from = 0
      let total = 0
      while (!cancelled) {
        const { data, error } = await supabase
          .from('repair_request_items')
          .select('id,service_ids')
          .eq('technician_id', glassTechnicianId)
          .gte('received_at', start)
          .lt('received_at', end.toISOString())
          .order('id')
          .range(from, from + 999)
        if (error) {
          if (!cancelled) setGlassLiveCount(null)
          return
        }
        total += (data || []).filter(row =>
          (row.service_ids || []).some((id: string) => glassIds.has(id))
        ).length
        if (!data || data.length < 1000) break
        from += 1000
      }
      if (!cancelled) setGlassLiveCount(total)
    }
    loadGlassCount()
    return () => { cancelled = true }
  }, [teamMode, glassTechnicianId, glassServices, recentProcessed])

  async function fetchServices() {
    let { data } = await supabase.from('services').select('id, name, status_mapping, is_active')
    if (data) {
      for (const glassService of GLASS_SERVICES) {
        if (!data.some(s => s.name === glassService.name)) {
          await supabase.from('services').insert({
            name: glassService.name,
            status_mapping: glassService.statusMapping,
            is_active: true,
          })
        }
      }
      const refreshed = await supabase
        .from('services')
        .select('id, name, status_mapping, is_active')
        .order('name')
      data = refreshed.data || data
      setGlassServices((data || []).filter(s => GLASS_SERVICES.some(gs => gs.name === s.name)))
    }
  }

  async function fetchGlassTechnicians() {
    const { data } = await supabase
      .from('technicians_vendors')
      .select('id,name,type,is_active')
      .eq('type', 'glass')
      .eq('is_active', true)
      .order('name')
    setGlassTechnicians(data || [])
  }

  async function fetchOpenDates() {
    const today = getDubaiDateStr()
    const lookbackStart = new Date(new Date(today).getTime() - 13 * 86400000).toISOString().split('T')[0]

    const { data } = await supabase
      .from('daily_technician_stock')
      .select('stock_date, locked_at')
      .gte('stock_date', lookbackStart)
      .lt('stock_date', today)

    const byDate = new Map<string, boolean[]>()
    ;(data || []).forEach((row: any) => {
      const arr = byDate.get(row.stock_date) || []
      arr.push(!!row.locked_at)
      byDate.set(row.stock_date, arr)
    })

    // Yesterday is always offered, even with zero stock rows yet — that's
    // exactly the "didn't touch it at all before closing" case.
    const yesterday = new Date(new Date(today).getTime() - 86400000).toISOString().split('T')[0]
    const candidates = new Set<string>([yesterday])
    byDate.forEach((lockedFlags, date) => candidates.add(date))

    const open = Array.from(candidates)
      .filter(date => {
        const flags = byDate.get(date)
        return !flags || flags.length === 0 || !flags.every(Boolean)
      })
      .sort((a, b) => b.localeCompare(a))

    setOpenDates(open)
    setReceivingDate(today)
  }

  // Keep focus on IMEI input automatically for continuous scanning
  useEffect(() => {
    inputRef.current?.focus()
  }, [mode])

  useEffect(() => {
    processQueue()
  }, [queue])

  async function handleScanSubmit(e: React.FormEvent) {
    e.preventDefault()
    const cleanImei = imeiInput.trim()
    if (!cleanImei) return

    if (teamMode === 'glass') {
      setImeiInput('')
      setTimeout(() => inputRef.current?.focus(), 0)
      glassScanQueueRef.current.push(cleanImei)
      void processGlassQueue()
      return
    }

    if (mode === 'reject' && !rejectionReason.trim()) {
      playWarning()
      alert('Please enter a rejection reason before scanning in Reject mode.')
      return
    }

    // Placeholder number -> find its Assigned phone before receiving or rejecting it.
    if (PLACEHOLDER_RE.test(cleanImei)) {
      setImeiInput('')
      setReplaceError('')
      const { data: found, error: findErr } = await supabase
        .from('repair_request_items')
        .select('id, model, remarks')
        .eq('imei', cleanImei)
        .eq('current_status', 'Assigned')
        .maybeSingle()

      if (findErr || !found) {
        playError()
        setReplaceError(`No phone currently assigned with number ${cleanImei}.`)
        return
      }
      if (mode === 'reject' && !replaceRejectedPlaceholder) {
        enqueueReceive(cleanImei, found.id)
        return
      }
      setReplaceInput('')
      setPendingReplace({ number: cleanImei, itemId: found.id, model: found.model, remarks: found.remarks })
      setTimeout(() => replaceInputRef.current?.focus(), 0)
      return
    }

    enqueueReceive(cleanImei)
  }

  async function processGlassQueue() {
    if (glassScanningRef.current) return
    glassScanningRef.current = true
    try {
      while (glassScanQueueRef.current.length > 0) {
        const imei = glassScanQueueRef.current.shift()
        if (!imei) continue
        if (glassRemoveMode) await removeGlassScan(imei)
        else await submitGlassScan(imei)
      }
    } finally {
      glassScanningRef.current = false
      setTimeout(() => inputRef.current?.focus(), 0)
    }
  }

  async function removeGlassScan(cleanImei: string) {
    if (!glassTechnicianId) {
      playWarning()
      alert('Select a Glass technician before removing.')
      return
    }
    if (!/^\d{15}$/.test(cleanImei)) {
      playError()
      alert('Glass Team: scan a valid 15-digit IMEI.')
      return
    }

    const { data: matches, error: findError } = await supabase
      .from('repair_request_items')
      .select('id,service_ids,current_status')
      .eq('imei', cleanImei)
      .eq('technician_id', glassTechnicianId)
      .eq('current_status', glassStatus)
      .order('received_at', { ascending: false })
      .limit(20)

    if (findError) {
      playError()
      alert(`Could not find Glass record: ${findError.message}`)
      return
    }

    const match = (matches || []).find((row: any) =>
      (!glassServiceId || (row.service_ids || []).includes(glassServiceId)) &&
      (row.service_ids || []).some((id: string) => glassServices.some(service => service.id === id))
    )
    if (!match) {
      playError()
      alert('IMEI is not currently recorded for this Glass technician/status/service.')
      return
    }

    const { error: deleteError } = await supabase
      .from('repair_request_items')
      .delete()
      .eq('id', match.id)
    if (deleteError) {
      playError()
      alert(`Error removing Glass scan: ${deleteError.message}`)
      return
    }

    setImeiInput('')
    setRecentProcessed(prev => [{
      imei: cleanImei,
      mode: 'glass-remove',
      status: 'Removed',
      technician: glassTechnicians.find(t => t.id === glassTechnicianId)?.name || 'Unknown',
      services: [glassServices.find(s => s.id === glassServiceId)?.name || 'Glass'],
      time: new Date().toLocaleTimeString(),
    }, ...prev.slice(0, 9)])
    setGlassLiveCount(count => count === null ? count : Math.max(0, count - 1))
    playSuccess()
  }

  async function submitGlassScan(cleanImei: string) {
    if (!/^\d{15}$/.test(cleanImei)) {
      playError()
      alert('Glass Team: scan a valid 15-digit IMEI.')
      return
    }
    if (!glassTechnicianId || !glassServiceId || !glassStatus) {
      playWarning()
      alert('Select a Glass technician, service and status before scanning.')
      return
    }

    const existingRows: { current_status: string | null; service_ids: string[] | null }[] = []
    let offset = 0
    while (true) {
      const { data, error } = await supabase
        .from('repair_request_items')
        .select('current_status,service_ids')
        .eq('imei', cleanImei)
        .order('id')
        .range(offset, offset + 999)
      if (error) {
        playError()
        alert(`Could not check duplicate IMEI: ${error.message}`)
        return
      }
      existingRows.push(...(data || []))
      if (!data || data.length < 1000) break
      offset += data.length
    }

    const decision = glassScanDecision(existingRows, glassStatus, glassServiceId)
    if (decision === 'pending') {
      playError()
      alert('IMEI has Pending/Assigned status and cannot be scanned for Glass.')
      return
    }

    if (decision === 'duplicate') {
      playWarning()
      if (!window.confirm('This IMEI is already recorded for this Glass service and status. Add it again?')) return
    }

    const devicePromise = fetch(`/api/device?imei=${cleanImei}`)
      .then(async res => {
        const result = await res.json()
        return result.success && result.device
          ? { model: result.device.model, gb: result.device.gb, color: result.device.color }
          : null
      })
      .catch(() => null)

    const { data: authData } = await supabase.auth.getUser()
    const user = authData.user
    const { data: inserted, error } = await supabase
      .from('repair_request_items')
      .insert({
        technician_id: glassTechnicianId,
        service_ids: [glassServiceId],
        imei: cleanImei,
        model: '',
        storage_gb: '',
        color: '',
        current_status: glassStatus,
        assigned_by: user?.id || null,
        received_at: new Date().toISOString(),
        received_by: user?.id || null,
      })
      .select('id')
      .single()

    if (error) {
      playError()
      alert(`Glass scan failed: ${error.message}`)
      return
    }

    void devicePromise.then(async device => {
      if (device && inserted?.id) {
        await supabase
          .from('repair_request_items')
          .update({ model: device.model || '', storage_gb: device.gb || '', color: device.color || '' })
          .eq('id', inserted.id)
      }
    })

    if (inserted?.id) {
      await supabase.from('repair_history_events').insert({
        repair_request_item_id: inserted.id,
        imei: cleanImei,
        technician_id: glassTechnicianId,
        service_id: glassServiceId,
        event_type: glassStatus.toUpperCase(),
        status_snapshot: glassStatus,
        performed_by: user?.id || null,
      })
    }

    const technician = glassTechnicians.find(t => t.id === glassTechnicianId)?.name || 'Unknown'
    const service = glassServices.find(s => s.id === glassServiceId)?.name || 'Glass'
    setRecentProcessed(prev => [{
      imei: cleanImei,
      mode: 'glass',
      status: glassStatus,
      technician,
      services: [service],
      time: new Date().toLocaleTimeString(),
    }, ...prev.slice(0, 9)])
    setGlassLiveCount(count => count === null ? 1 : count + 1)
    setImeiInput('')
    playSuccess()
  }

  async function handleReplaceSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!pendingReplace || replaceBusy) return
    const realImei = replaceInput.trim()
    if (!realImei) return
    setReplaceError('')

    if (!/^\d{15}$/.test(realImei)) {
      playError()
      setReplaceError('Scan a valid 15-digit IMEI.')
      return
    }

    setReplaceBusy(true)
    try {
      // The real IMEI must not already be an active (Assigned) phone elsewhere.
      const { data: active } = await supabase
        .from('repair_request_items')
        .select('id')
        .eq('imei', realImei)
        .eq('current_status', 'Assigned')
        .limit(1)
      if (active && active.length > 0) {
        throw new Error(`IMEI ${realImei} is already assigned in another repair flow.`)
      }

      // Pull model/storage/colour from Master Data if the IMEI is there (optional).
      const patch: any = { imei: realImei }
      try {
        const res = await fetch(`/api/device?imei=${realImei}`)
        const r = await res.json()
        if (r.success && r.device) {
          patch.model = r.device.model ?? pendingReplace.model
          patch.storage_gb = r.device.gb ?? ''
          patch.color = r.device.color ?? ''
        }
      } catch {
        /* Master lookup is a bonus - keep the typed model if it fails */
      }
      const note = `Placeholder ${pendingReplace.number} replaced by IMEI ${realImei}`
      patch.remarks = pendingReplace.remarks ? `${pendingReplace.remarks} | ${note}` : note

      const { error: updErr } = await supabase
        .from('repair_request_items')
        .update(patch)
        .eq('id', pendingReplace.itemId)
      if (updErr) throw new Error(updErr.message)

      // Keep the history log consistent with the new identifier.
      await supabase
        .from('repair_history_events')
        .update({ imei: realImei })
        .eq('repair_request_item_id', pendingReplace.itemId)

      setPendingReplace(null)
      setReplaceInput('')
      enqueueReceive(realImei)
    } catch (err: any) {
      playError()
      setReplaceError(err.message || 'Could not replace the number.')
    } finally {
      setReplaceBusy(false)
    }
  }

  function cancelReplace() {
    setPendingReplace(null)
    setReplaceInput('')
    setReplaceError('')
    setTimeout(() => inputRef.current?.focus(), 0)
  }

  function enqueueReceive(cleanImei: string, itemId?: string) {
    const alreadyQueued = queueRef.current.some(q => q.imei === cleanImei && (q.status === 'Queued' || q.status === 'Processing'))
    if (alreadyQueued) {
      setImeiInput('')
      return
    }

    const newItem: QueueItem = {
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
      imei: cleanImei,
      itemId,
      mode,
      rejectionReason: mode === 'reject' ? rejectionReason.trim() : null,
      status: 'Queued',
      time: new Date().toLocaleTimeString(),
      forDate: receivingDate || getDubaiDateStr()
    }

    setQueue(prev => [newItem, ...prev])
    setImeiInput('')
    if (inputRef.current) {
      inputRef.current.focus()
    }
  }

  // Asia/Dubai is a fixed UTC+4 offset (no DST) — matches the boundary used
  // by the Repair Request List, so a receive always lands on the same
  // calendar day that page shows it on.
  function getDubaiDateStr() {
    return new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString().split('T')[0]
  }

  // The real scan moment for "today"; a fixed mid-day timestamp (Dubai, UTC+4)
  // when catching up on an earlier day, so it safely falls inside that day's
  // boundary everywhere else that reads it.
  function timestampFor(dateStr: string) {
    return dateStr === getDubaiDateStr()
      ? new Date().toISOString()
      : new Date(`${dateStr}T12:00:00+04:00`).toISOString()
  }

  async function isDayLockedForTechnician(technicianId: string, dateStr: string) {
    const { data } = await supabase
      .from('daily_technician_stock')
      .select('locked_at')
      .eq('technician_id', technicianId)
      .eq('stock_date', dateStr)
      .limit(1)
    return !!(data && data[0]?.locked_at)
  }

  async function updateTechnicianDailyStock(technicianId: string, computedStatus: string, isRejected: boolean, forDate: string) {
    if (!technicianId) return
    const todayStr = forDate

    // 1. Check if daily stock row exists for this technician today
    const { data: existingRecords, error: fetchError } = await supabase
      .from('daily_technician_stock')
      .select('*')
      .eq('technician_id', technicianId)
      .eq('stock_date', todayStr)
      .limit(1)

    if (fetchError) {
      console.error('Error fetching daily technician stock:', fetchError.message)
      return
    }

    let currentRecord = existingRecords && existingRecords.length > 0 ? existingRecords[0] : null

    // A locked day's aggregate counts are immutable — never touch them here.
    // The receive event itself is still recorded on the item (already
    // written before this function runs), it just won't move this
    // technician's stock counters for an already-locked date.
    if (currentRecord?.locked_at) {
      console.warn(`Skipped daily stock update: ${todayStr} is locked for technician ${technicianId}`)
      return
    }

    // Determine increment mappings
    const incReceivedBack = 1
    const incRepaired = (!isRejected && computedStatus === 'Repaired') ? 1 : 0
    const incReworked = (!isRejected && computedStatus === 'Reworked') ? 1 : 0
    const incOpened = (!isRejected && computedStatus === 'Opened') ? 1 : 0
    const incChecked = (!isRejected && computedStatus === 'Checked') ? 1 : 0
    const incClosed = (!isRejected && computedStatus === 'Closed') ? 1 : 0
    const incRejected = isRejected ? 1 : 0

    if (currentRecord) {
      // Update existing record
      const newClosingPending = Math.max(0, (currentRecord.closing_pending || 0) - 1)
      await supabase
        .from('daily_technician_stock')
        .update({
          received_back: (currentRecord.received_back || 0) + incReceivedBack,
          repaired: (currentRecord.repaired || 0) + incRepaired,
          reworked: (currentRecord.reworked || 0) + incReworked,
          opened: (currentRecord.opened || 0) + incOpened,
          checked: (currentRecord.checked || 0) + incChecked,
          closed: (currentRecord.closed || 0) + incClosed,
          rejected_return: (currentRecord.rejected_return || 0) + incRejected,
          closing_pending: newClosingPending
        })
        .eq('id', currentRecord.id)
    } else {
      // Insert new record for today
      await supabase
        .from('daily_technician_stock')
        .insert({
          technician_id: technicianId,
          stock_date: todayStr,
          received_back: incReceivedBack,
          repaired: incRepaired,
          reworked: incReworked,
          opened: incOpened,
          checked: incChecked,
          closed: incClosed,
          rejected_return: incRejected,
          closing_pending: 0
        })
    }
  }

  async function processQueue() {
    if (processingRef.current) return
    
    const nextItem = queueRef.current.find(q => q.status === 'Queued')
    if (!nextItem) return

    processingRef.current = true
    setQueue(prev => prev.map(q => q.id === nextItem.id ? { ...q, status: 'Processing' } : q))

    try {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) throw new Error('Session expired. Please log in.')

      // 1. Search for latest item by IMEI (Explicit foreign key specified to fix ambiguity)
      let itemQuery = supabase
        .from('repair_request_items')
        .select(`
          *,
          technicians_vendors!repair_request_items_technician_id_fkey (id, name, type),
          repair_requests (reference_number, user_id, status)
        `)
        .eq('imei', nextItem.imei)
      if (nextItem.itemId) itemQuery = itemQuery.eq('id', nextItem.itemId)
      const { data, error } = await itemQuery
        .order('created_at', { ascending: false })
        .limit(1)

      if (error) throw new Error(error.message)
      if (!data || data.length === 0) throw new Error(`No repair record found`)

      const itemData = data[0]

      if (itemData.received_at) {
        const refNo = itemData.repair_requests?.reference_number || 'Unknown'
        throw new Error(`Already received (${refNo})`)
      }

      if (itemData.technician_id && await isDayLockedForTechnician(itemData.technician_id, nextItem.forDate)) {
        throw new Error(`${nextItem.forDate} is locked for this technician — can't receive into it`)
      }

      const ids = itemData.service_ids && itemData.service_ids.length > 0
        ? itemData.service_ids
        : (itemData.service_id ? [itemData.service_id] : [])

      const isRejectedMode = nextItem.mode === 'reject'
      let serviceNames: string[] = []
      if (ids.length > 0) {
        const { data: assignedServices, error: serviceError } = await supabase
          .from('services')
          .select('id,name')
          .in('id', ids)
        if (serviceError) throw new Error(`Could not check assigned services: ${serviceError.message}`)
        serviceNames = resolveRepairServiceNames(ids, assignedServices || [], !isRejectedMode)
      }
      const computedStatus = isRejectedMode ? 'Rejected' : repairReceiveStatus(serviceNames)

      const updatePayload: any = {
        current_status: computedStatus,
        received_at: timestampFor(nextItem.forDate),
        received_by: user.id,
        rejection_reason: nextItem.rejectionReason
      }

      // 2. Update item record
      const { error: updateError } = await supabase
        .from('repair_request_items')
        .update(updatePayload)
        .eq('id', itemData.id)

      if (updateError) throw new Error(updateError.message)

      // 3. Log history event
      const primaryServiceId = ids[0] || null
      await supabase.from('repair_history_events').insert([{
        repair_request_item_id: itemData.id,
        repair_request_id: itemData.repair_request_id,
        imei: itemData.imei,
        technician_id: itemData.technician_id,
        service_id: primaryServiceId,
        event_type: computedStatus.toUpperCase(),
        status_snapshot: computedStatus,
        rejection_reason: nextItem.rejectionReason,
        performed_by: user.id
      }])

      // 4. Automatically update Technician Daily Stock Counters
      if (itemData.technician_id) {
        await updateTechnicianDailyStock(itemData.technician_id, computedStatus, isRejectedMode, nextItem.forDate)
      }

      const successDetails = {
        referenceNo: itemData.repair_requests?.reference_number,
        technician: itemData.technicians_vendors?.name || 'Unknown',
        services: serviceNames,
        computedStatus
      }

      setQueue(prev => prev.map(q => q.id === nextItem.id ? { ...q, status: 'Success', details: successDetails } : q))
      playSuccess()

      setRecentProcessed(prev => [{
        imei: nextItem.imei,
        mode: nextItem.mode,
        status: computedStatus,
        technician: itemData.technicians_vendors?.name || 'Unknown',
        services: serviceNames,
        time: nextItem.time
      }, ...prev.slice(0, 9)])

    } catch (err: any) {
      setQueue(prev => prev.map(q => q.id === nextItem.id ? { ...q, status: 'Error', errorMsg: err.message || 'Failed' } : q))
      playError()
    } finally {
      processingRef.current = false
      setTimeout(() => processQueue(), 20)
    }
  }

  return (
    <div className="max-w-3xl space-y-6">
      <div className="bg-white p-6 rounded-lg shadow-sm border">
        <h2 className="text-xl font-bold text-gray-900">Repair Receive & Blazing-Fast Continuous Scanning</h2>
        <p className="text-sm text-gray-600">Scan items back-to-back instantly. Automatically updates daily technician stock metrics.</p>
      </div>

      <div className="bg-white p-4 rounded-lg shadow-sm border flex items-center space-x-6">
        <span className="text-sm font-semibold text-gray-700">Operation Mode:</span>
        <label className="flex items-center space-x-2 cursor-pointer font-medium text-sm text-gray-900">
          <input
            type="radio"
            name="teamMode"
            checked={teamMode === 'repair'}
            onChange={() => setTeamMode('repair')}
            className="w-4 h-4 text-slate-900"
          />
          <span>Repair Team</span>
        </label>
        <label className="flex items-center space-x-2 cursor-pointer font-medium text-sm text-gray-900">
          <input
            type="radio"
            name="teamMode"
            checked={teamMode === 'glass'}
            onChange={() => setTeamMode('glass')}
            className="w-4 h-4 text-slate-900"
          />
          <span>Glass Team</span>
        </label>
      </div>

      {teamMode === 'repair' && (
      <div className="bg-white p-4 rounded-lg shadow-sm border flex items-center space-x-6">
        <span className="text-sm font-semibold text-gray-700">Receive Action:</span>
        <label className="flex items-center space-x-2 cursor-pointer font-medium text-sm text-gray-900">
          <input 
            type="radio" 
            name="receiveMode"
            checked={mode === 'receive'}
            onChange={() => setMode('receive')}
            className="w-4 h-4 text-slate-900"
          />
          <span>Receive Mode</span>
        </label>
        <label className="flex items-center space-x-2 cursor-pointer font-medium text-sm text-gray-900">
          <input 
            type="radio" 
            name="receiveMode"
            checked={mode === 'reject'}
            onChange={() => setMode('reject')}
            className="w-4 h-4 text-slate-900"
          />
          <span>Reject Mode</span>
        </label>
      </div>
      )}

      {teamMode === 'repair' && (
      <div className="bg-white p-4 rounded-lg shadow-sm border flex items-center gap-3">
        <label className="text-sm font-semibold text-gray-700">Receiving for:</label>
        <select
          value={receivingDate}
          onChange={(e) => setReceivingDate(e.target.value)}
          className="px-3 py-2 text-sm border rounded-lg font-mono font-semibold bg-white focus:outline-none focus:ring-2 focus:ring-slate-900"
        >
          <option value={getDubaiDateStr()}>Today ({getDubaiDateStr()})</option>
          {openDates.map(d => (
            <option key={d} value={d}>{d} (catching up)</option>
          ))}
        </select>
        {receivingDate !== getDubaiDateStr() && (
          <span className="text-xs font-semibold text-amber-700">
            ⚠ Scans will be dated and counted for {receivingDate}, not right now.
          </span>
        )}
      </div>
      )}

      {teamMode === 'glass' && (
        <div className="bg-white p-4 rounded-lg shadow-sm border grid grid-cols-1 md:grid-cols-4 gap-3">
          <label className="text-sm text-gray-700 space-y-1">
            <span className="font-semibold">Glass Technician</span>
            <select value={glassTechnicianId} onChange={e => setGlassTechnicianId(e.target.value)} className="w-full border rounded-lg p-2.5 text-sm bg-white">
              <option value="">Select technician</option>
              {glassTechnicians.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
          <label className="text-sm text-gray-700 space-y-1">
            <span className="font-semibold">Glass Service</span>
            <select value={glassServiceId} onChange={e => setGlassServiceId(e.target.value)} className="w-full border rounded-lg p-2.5 text-sm bg-white">
              <option value="">Select service</option>
              {glassServices.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
          <label className="text-sm text-gray-700 space-y-1">
            <span className="font-semibold">Status</span>
            <select value={glassStatus} onChange={e => setGlassStatus(e.target.value)} className="w-full border rounded-lg p-2.5 text-sm bg-white">
              {GLASS_STATUSES.map(status => <option key={status} value={status}>{status}</option>)}
            </select>
          </label>
          <div className="md:col-span-3 text-sm rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 flex items-center justify-between">
            <span className="font-semibold text-slate-700">Selected Glass technician total today</span>
            <span className="text-lg font-bold font-mono text-slate-900">
              {glassLiveCount === null ? '—' : glassLiveCount}
            </span>
          </div>
          <div className="text-sm text-gray-700 space-y-1">
            <span className="font-semibold block">Glass Action</span>
            <button
              type="button"
              onClick={() => setGlassRemoveMode(v => !v)}
              className={`w-full px-3 py-2.5 rounded-lg text-sm font-bold border ${glassRemoveMode ? 'bg-red-700 text-white border-red-700' : 'bg-white text-red-700 border-red-300 hover:bg-red-50'}`}
            >
              {glassRemoveMode ? 'Remove Mode On' : 'Remove'}
            </button>
          </div>
        </div>
      )}

      {teamMode === 'repair' && mode === 'reject' && (
        <div className="bg-amber-50 border border-amber-200 p-4 rounded-lg space-y-2">
          <label className="block text-sm font-semibold text-amber-900">Rejection Reason (Required)</label>
          <input 
            type="text"
            placeholder="Enter reason for rejection..."
            value={rejectionReason}
            onChange={(e) => setRejectionReason(e.target.value)}
            className="w-full bg-white text-gray-900 border border-amber-300 p-3 rounded-lg focus:ring-2 focus:ring-amber-900 outline-none text-sm font-sans"
          />
          <label className="flex items-center gap-2 text-sm text-amber-900">
            <input type="checkbox" checked={replaceRejectedPlaceholder} onChange={e => setReplaceRejectedPlaceholder(e.target.checked)} />
            Replace placeholder number with IMEI before rejecting
          </label>
        </div>
      )}

      {/* Continuous Scanner Input Form */}
      <div className={`p-6 rounded-lg shadow-sm border ${teamMode === 'glass' || mode === 'receive' ? 'bg-white' : 'bg-red-50/20 border-red-200'}`}>
        {pendingReplace && (
          <form onSubmit={handleReplaceSubmit} className="mb-4 p-4 rounded-lg border border-amber-300 bg-amber-50 space-y-3">
            <p className="text-sm font-medium text-amber-900">
              Number <span className="font-mono font-bold">{pendingReplace.number}</span>
              {pendingReplace.model ? ` (${pendingReplace.model})` : ''} found. Scan the real IMEI to replace it, then it will be received.
            </p>
            <div className="flex gap-2">
              <input
                ref={replaceInputRef}
                type="text"
                value={replaceInput}
                onChange={(e) => setReplaceInput(e.target.value)}
                placeholder="Scan IMEI / Replace IMEI..."
                disabled={replaceBusy}
                className="flex-1 bg-white text-gray-900 placeholder:text-gray-400 border border-gray-300 p-3 rounded-lg focus:ring-2 focus:ring-slate-900 outline-none font-mono"
              />
              <button type="button" onClick={cancelReplace} className="border border-gray-300 text-gray-700 px-4 rounded-lg text-sm cursor-pointer">Cancel</button>
            </div>
          </form>
        )}
        {replaceError && <p className="mb-3 text-sm font-medium text-red-700">{replaceError}</p>}

        <form onSubmit={handleScanSubmit} className="space-y-3">
          <label className="block text-sm font-bold text-gray-900">
            {teamMode === 'glass'
              ? glassRemoveMode ? '🗑 Glass Team — Scan IMEI to Remove' : '🪟 Glass Team — Scan Completed IMEI'
              : mode === 'receive' ? '📥 Continuous Scan IMEI to Receive' : '❌ Continuous Scan IMEI to Reject'}
          </label>
          <div className="flex gap-4">
            <input 
              ref={inputRef}
              autoFocus
              type="text"
              placeholder="Scan barcode or type IMEI..."
              value={imeiInput}
              onChange={(e) => setImeiInput(e.target.value)}
              disabled={!!pendingReplace}
              className="flex-1 bg-white disabled:bg-gray-100 text-gray-900 placeholder:text-gray-400 border border-gray-300 p-3.5 rounded-lg focus:ring-2 focus:ring-slate-900 outline-none font-mono text-base"
            />
          </div>
          <p className="text-xs text-gray-500">Input auto-clears instantly so you can scan the next device right away.</p>
        </form>
      </div>

      {/* Background Queue Monitor */}
      {queue.length > 0 && (
        <div className="bg-white p-4 rounded-lg shadow-sm border space-y-3">
          <div className="flex justify-between items-center">
            <h3 className="text-sm font-bold text-gray-800">Processing Queue</h3>
            <span className="bg-amber-600 text-white text-xs px-2.5 py-0.5 rounded-full font-mono font-bold">
              {queue.filter(q => q.status === 'Success').length} / {queue.length} Processed
            </span>
          </div>
          <div className="max-h-48 overflow-y-auto divide-y font-mono text-xs">
            {queue.map(q => (
              <div key={q.id} className="py-2 flex items-center justify-between gap-4">
                <span className="font-bold text-gray-900">{q.imei}</span>
                <div>
                  {q.status === 'Queued' && <span className="text-gray-500">Queued...</span>}
                  {q.status === 'Processing' && <span className="text-blue-600 animate-pulse">Processing...</span>}
                  {q.status === 'Success' && <span className="text-emerald-700 font-bold">✓ {q.details?.computedStatus}</span>}
                  {q.status === 'Error' && <span className="text-red-600 font-sans">✕ {q.errorMsg}</span>}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Recent Success Feed */}
      {recentProcessed.length > 0 && (
        <div className="bg-white p-4 rounded-lg shadow-sm border space-y-3">
          <h3 className="text-sm font-bold text-gray-800">Recently Scanned & Logged</h3>
          <div className="divide-y text-xs font-mono">
            {recentProcessed.map((item, idx) => (
              <div key={idx} className="py-2.5 flex justify-between items-center gap-4">
                <div>
                  <span className="font-bold text-gray-900">{item.imei}</span>
                  <span className="ml-2 text-gray-500 font-sans">({item.technician})</span>
                </div>
                <div className="flex items-center space-x-2">
                  <span className={`px-2 py-0.5 rounded font-bold ${item.mode === 'receive' ? 'bg-slate-900 text-white' : 'bg-red-700 text-white'}`}>
                    {item.status}
                  </span>
                  <span className="text-gray-400 font-sans">{item.time}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}