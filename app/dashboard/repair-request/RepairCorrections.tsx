'use client'

import { useState } from 'react'
import type { RepairCorrectionItem } from '@/lib/repairCorrections'

type Option = { id: string; name: string }
type Props = {
  technicians: Option[]
  services: Option[]
  onSaved: () => void
}
type Preview = { items: RepairCorrectionItem[]; missing: string[] }

export default function RepairCorrections({ technicians, services, onSaved }: Props) {
  const [mode, setMode] = useState<'transfer' | 'services'>('transfer')
  const [date, setDate] = useState('')
  const [source, setSource] = useState('')
  const [destination, setDestination] = useState('')
  const [imeis, setImeis] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [serviceIds, setServiceIds] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState('')

  function invalidate() {
    setPreview(null)
    setError('')
    setResult('')
  }

  async function submit(action: 'preview' | 'save') {
    if (action === 'save' && !window.confirm(`Apply ${mode === 'transfer' ? 'technician transfer' : 'service change'} to ${preview?.items.length} phone(s)? Status and dates will stay unchanged.`)) return
    setBusy(true)
    setError('')
    setResult('')
    try {
      const response = await fetch('/api/repair-request/corrections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, mode, date, source, destination, imeis, items: preview?.items, serviceIds }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Correction request failed.')
      if (action === 'preview') {
        if (!Array.isArray(data.items) || !Array.isArray(data.missing)) throw new Error('Invalid preview returned.')
        setPreview(data)
        setServiceIds(data.items[0]?.service_ids || [])
      } else {
        if (data.count !== preview?.items.length) throw new Error('Unexpected saved count. Preview again to verify.')
        setResult(`Updated ${data.count} phone(s). Status and dates unchanged.`)
        setPreview(null)
        onSaved()
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Correction request failed.')
      setPreview(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="bg-white p-4 rounded-lg shadow-sm border space-y-3">
      <h3 className="font-bold text-gray-900">Technician Transfer / Service Change</h3>
      <p className="text-xs text-gray-600">
        {mode === 'transfer'
          ? 'Select a start date and current technician. The latest matching record per IMEI from that date onward is transferred.'
          : 'Scan one IMEI. The latest repair record for that IMEI is selected.'} Status and assigned/received dates stay unchanged.
      </p>
      <fieldset disabled={busy} className="space-y-3 disabled:opacity-60">
        <div className="flex gap-3">
          <label className="text-sm"><input type="radio" name="correction-mode" checked={mode === 'transfer'} onChange={() => { setMode('transfer'); invalidate() }} /> Technician Transfer</label>
          <label className="text-sm"><input type="radio" name="correction-mode" checked={mode === 'services'} onChange={() => { setMode('services'); invalidate() }} /> Service Change</label>
        </div>
        <div className="grid sm:grid-cols-3 gap-3">
          {mode === 'transfer' && <label className="text-sm">
            <span className="block mb-1">From date (Dubai)</span>
            <input type="date" value={date} onChange={e => { setDate(e.target.value); invalidate() }} className="w-full border rounded p-2" />
          </label>}
          {mode === 'transfer' && <label className="text-sm">
            <span className="block mb-1">Current technician</span>
            <select value={source} onChange={e => { setSource(e.target.value); invalidate() }} className="w-full border rounded p-2">
              <option value="">Choose current technician</option>
              {technicians.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>}
          {mode === 'transfer' && <label className="text-sm">
            <span className="block mb-1">Destination technician</span>
            <select value={destination} onChange={e => { setDestination(e.target.value); invalidate() }} className="w-full border rounded p-2">
              <option value="">Choose destination technician</option>
              {technicians.filter(t => t.id !== source).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>}
        </div>
        <label className="block text-sm">
          <span className="block mb-1">{mode === 'transfer' ? 'Paste IMEIs in bulk (up to 500)' : 'Scan / enter one IMEI'}</span>
          <textarea value={imeis} onChange={e => { setImeis(e.target.value); invalidate() }} rows={mode === 'transfer' ? 4 : 1} className="w-full border rounded p-2 font-mono" />
        </label>
        <button type="button" disabled={!imeis.trim() || (mode === 'transfer' && (!date || !source || !destination || destination === source))} onClick={() => void submit('preview')} className="px-3 py-2 border rounded text-sm font-semibold disabled:opacity-50">
          {busy ? 'Working...' : 'Preview correction'}
        </button>
        {preview && <div className="space-y-3">
          {preview.missing.length > 0 && <p role="alert" className="text-sm text-red-700">{mode === 'transfer'
            ? `Not found for this technician from this date: ${preview.missing.join(', ')}.`
            : `No repair record found: ${preview.missing.join(', ')}.`} Correct the input before saving.</p>}
          <div className="max-h-64 overflow-auto border rounded">
            <table className="w-full text-xs text-left">
              <thead className="bg-gray-50"><tr><th className="p-2">IMEI</th><th className="p-2">Model</th><th className="p-2">Status</th><th className="p-2">Assigned (Dubai)</th><th className="p-2">Received (Dubai)</th><th className="p-2">Current services</th></tr></thead>
              <tbody>{preview.items.map(item => <tr key={item.id} className="border-t">
                <td className="p-2 font-mono">{item.imei}</td>
                <td className="p-2">{item.model}</td>
                <td className="p-2">{item.current_status}</td>
                <td className="p-2">{new Date(item.created_at).toLocaleString('en-GB', { timeZone: 'Asia/Dubai' })}</td>
                <td className="p-2">{item.received_at ? new Date(item.received_at).toLocaleString('en-GB', { timeZone: 'Asia/Dubai' }) : 'Pending'}</td>
                <td className="p-2">{(item.service_ids || []).map(id => services.find(s => s.id === id)?.name || id).join(', ')}</td>
              </tr>)}</tbody>
            </table>
          </div>
          {mode === 'services' && preview.items.length === 1 && <div className="grid sm:grid-cols-2 gap-2">
            {services.map(service => <label key={service.id} className="text-sm flex gap-2 items-center">
              <input type="checkbox" checked={serviceIds.includes(service.id)} onChange={e => setServiceIds(prev => e.target.checked ? [...prev, service.id] : prev.filter(id => id !== service.id))} />
              {service.name}
            </label>)}
            {(preview.items[0].service_ids || []).filter(id => !services.some(s => s.id === id)).map(id => <label key={id} className="text-sm flex gap-2 items-center">
              <input type="checkbox" checked={serviceIds.includes(id)} onChange={e => setServiceIds(prev => e.target.checked ? [...prev, id] : prev.filter(value => value !== id))} />
              Existing inactive service ({id})
            </label>)}
          </div>}
          <button type="button" disabled={preview.items.length === 0 || preview.missing.length > 0 || (mode === 'services' && serviceIds.length === 0)} onClick={() => void submit('save')} className="px-3 py-2 bg-slate-900 text-white rounded text-sm font-bold disabled:opacity-50">
            Save {mode === 'transfer' ? 'technician transfer' : 'service change'}
          </button>
        </div>}
      </fieldset>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {result && <p role="status" className="text-sm text-green-700">{result}</p>}
    </section>
  )
}
