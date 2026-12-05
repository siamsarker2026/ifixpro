// app/dashboard/box-builder/page.tsx
'use client';

import React, { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase'; // Fixed Supabase client import
import { code128Svg } from '@/lib/code128';
import { removeImeiFromBox, deleteClosedBoxIfEmpty } from '@/lib/boxItems';

interface Box {
  id: string;
  box_number: string;
  grade: string;
  status: 'OPEN' | 'CLOSED';
  created_by: string;
  created_at: string;
  closed_by?: string;
  closed_at?: string;
  profiles?: { full_name?: string; email?: string };
  box_items?: { count: number }[];
}

interface BoxItem {
  id: string;
  box_id: string;
  imei: string;
  added_at: string;
  model?: string;
  gb?: string | number;
  color?: string;
  spec?: string;
  grade?: string;
  lookupError?: string;
}

// Device details come from Stock Master (device_master in the Master
// project), the same place Trace History and Faulty Pockets read.
async function lookupDevices(imeis: string[]): Promise<Record<string, any>> {
  if (imeis.length === 0) return {};
  const res = await fetch('/api/device/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imeis }),
  });
  if (!res.ok) throw new Error('Stock Master lookup failed');
  const json = await res.json();
  return json.devices || {};
}

// "128", "128GB" and "128 gb" all show as "128GB"
const gbLabel = (gb: unknown) => {
  const t = String(gb ?? '').trim().replace(/\s*gb$/i, '');
  return t && t !== 'N/A' ? `${t}GB` : 'N/A';
};

// Box grade comes from the phones' grades in Stock Master: one grade if
// every phone has it, otherwise "Mix".
const boxGradeOf = (items: { grade?: string }[]) => {
  const grades = Array.from(new Set(items.map(i => (i.grade || '').trim()).filter(Boolean)));
  if (items.length === 0) return 'Mix';
  return grades.length === 1 ? grades[0] : 'Mix';
};

export default function BoxBuilderDashboard() {
  const [openBoxes, setOpenBoxes] = useState<Box[]>([]);
  const [findInput, setFindInput] = useState('');
  const selectedBoxRef = useRef<Box | null>(null);
  const [findMessage, setFindMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [selectedBox, setSelectedBox] = useState<Box | null>(null);
  const [boxItems, setBoxItems] = useState<BoxItem[]>([]);
  const [scanInput, setScanInput] = useState('');
  const [scanMessage, setScanMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [scanning, setScanning] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetchBoxes();
  }, []);

  const fetchBoxes = async () => {
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from('boxes')
        .select(`*, profiles:created_by(full_name, email), box_items(count)`)
        .eq('status', 'OPEN') // closed boxes are opened by scanning their barcode
        .order('created_at', { ascending: false });

      if (error) throw error;
      if (data) setOpenBoxes(data as Box[]);
    } catch (err: any) {
      console.error('Error fetching boxes:', err.message);
    } finally {
      setLoading(false);
    }
  };

  // Scan (or type) a box number to open any box, open or closed
  const handleFindBox = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = findInput.trim().toUpperCase();
    if (!code) return;
    setFindMessage('');
    const { data, error } = await supabase
      .from('boxes')
      .select(`*, profiles:created_by(full_name, email)`)
      .eq('box_number', code)
      .maybeSingle();
    if (error) { setFindMessage('Error: ' + error.message); return; }
    if (!data) { setFindMessage(`No box found with number ${code}`); return; }
    setFindInput('');
    openBoxDetail(data as Box);
  };

  const handleCreateNewBox = async () => {
    setCreating(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        alert('Authentication required.');
        return;
      }

      const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const prefix = `BOX-${todayStr}-`;

      const { data: existingBoxes, error: fetchErr } = await supabase
        .from('boxes')
        .select('box_number')
        .ilike('box_number', `${prefix}%`)
        .order('box_number', { ascending: false })
        .limit(1);

      if (fetchErr) throw fetchErr;

      let nextSeq = 1;
      if (existingBoxes && existingBoxes.length > 0) {
        const lastBoxNum = existingBoxes[0].box_number;
        const seqPart = lastBoxNum.split('-')[2];
        if (seqPart) {
          nextSeq = parseInt(seqPart, 10) + 1;
        }
      }

      const newBoxNumber = `${prefix}${String(nextSeq).padStart(5, '0')}`;

      const { data: insertedBox, error: insertErr } = await supabase
        .from('boxes')
        .insert({
          box_number: newBoxNumber,
          grade: 'Mix',
          status: 'OPEN',
          created_by: user.id,
        })
        .select()
        .single();

      if (insertErr) throw insertErr;

      await fetchBoxes();
      if (insertedBox) {
        openBoxDetail(insertedBox);
      }
    } catch (err: any) {
      console.error('Error creating box:', err.message);
      alert('Failed to create box: ' + err.message);
    } finally {
      setCreating(false);
    }
  };

  const openBoxDetail = async (box: Box) => {
    selectedBoxRef.current = box;
    setSelectedBox(box);
    setScanMessage(null);
    await loadBoxItems(box.id);
  };

  const loadBoxItems = async (boxId: string) => {
    try {
      const { data: items, error } = await supabase
        .from('box_items')
        .select('*')
        .eq('box_id', boxId)
        .order('added_at', { ascending: false });

      if (error) throw error;

      if (!items) {
        setBoxItems([]);
        return;
      }
      const boxStatus = (selectedBoxRef.current?.id === boxId ? selectedBoxRef.current?.status : undefined);

      // One lookup for the whole box instead of one per phone
      let found: Record<string, any> = {};
      let failed = false;
      try { found = await lookupDevices(items.map((it: any) => it.imei)); } catch { failed = true; }

      const enrichedItems: BoxItem[] = items.map((item: any) => {
        const d = found[item.imei];
        if (!d) {
          return {
            ...item,
            model: 'Unknown Model',
            gb: item.gb || 'N/A',
            color: item.color || 'N/A',
            spec: 'Standard',
            grade: '',
            lookupError: failed ? 'Lookup failed' : 'Not found in Stock Master',
          };
        }
        return {
          ...item,
          model: d.model || 'Unknown Model',
          gb: item.gb || d.gb || 'N/A',
          color: item.color || d.color || 'N/A',
          spec: d.region_code || 'Standard',
          grade: d.grade || '',
        };
      });

      // A closed box with nothing left in it is deleted
      if (enrichedItems.length === 0 && boxStatus === 'CLOSED') {
        if (await deleteClosedBoxIfEmpty(boxId, 'CLOSED')) {
          setSelectedBox(null); setBoxItems([]); await fetchBoxes();
          alert('This closed box is empty, so it was deleted.');
          return;
        }
      }
      setBoxItems(enrichedItems);

      // Keep the saved box grade in step with its phones (shown on box cards)
      const derived = boxGradeOf(enrichedItems);
      if (!failed) {
        setSelectedBox(prev => {
          if (prev && prev.id === boxId && prev.status === 'OPEN' && prev.grade !== derived) {
            supabase.from('boxes').update({ grade: derived }).eq('id', boxId).then(() => fetchBoxes());
            return { ...prev, grade: derived };
          }
          return prev;
        });
      }
    } catch (err: any) {
      console.error('Error loading box items:', err.message);
    }
  };

  const handleScanSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!scanInput.trim() || !selectedBox || selectedBox.status === 'CLOSED') return;

    const imeiToScan = scanInput.trim();
    setScanInput('');
    setScanning(true);
    setScanMessage(null);

    try {
      let deviceRecord: any = null;
      let lookupFailed = false;
      try { deviceRecord = (await lookupDevices([imeiToScan]))[imeiToScan] || null; } catch { lookupFailed = true; }

      if (!deviceRecord) {
        setScanMessage({
          type: 'error',
          text: lookupFailed
            ? `❌ Could not reach Stock Master. Try again. (${imeiToScan})`
            : `❌ IMEI NOT FOUND IN STOCK MASTER (${imeiToScan})`,
        });
        setScanning(false);
        focusInput();
        return;
      }

      const { data: activeRepairs, error: repError } = await supabase
        .from('repair_request_items')
        .select('repair_request_id, current_status')
        .eq('imei', imeiToScan)
        .eq('current_status', 'Assigned'); // still with a technician

      if (!repError && activeRepairs && activeRepairs.length > 0) {
        setScanMessage({
          type: 'error',
          text: `❌ IMEI IN REPAIRING STATUS: This phone cannot be added to a box while it is under repair.`,
        });
        setScanning(false);
        focusInput();
        return;
      }

      const { data: { user } } = await supabase.auth.getUser();

      // Already in a box? Take it out of that box first (moving it here)
      let fromBox = '';
      const { data: prevBox } = await supabase
        .from('box_items')
        .select('box_id, boxes(box_number)')
        .eq('imei', imeiToScan)
        .maybeSingle();
      if (prevBox?.box_id === selectedBox.id) {
        setScanMessage({ type: 'error', text: `IMEI ${imeiToScan} is already in this box.` });
        setScanning(false);
        focusInput();
        return;
      }
      const moved = await removeImeiFromBox(imeiToScan);
      if (moved) fromBox = ` · moved from box ${moved.box_number}${moved.deleted ? ' (now empty, deleted)' : ''}`;

      const { error: insertItemErr } = await supabase.from('box_items').insert({
        box_id: selectedBox.id,
        imei: imeiToScan,
        gb: String(deviceRecord.gb || ''),
        color: String(deviceRecord.color || ''),
        added_by: user?.id,
      });

      if (insertItemErr) throw insertItemErr;

      // A boxed phone is no longer faulty stock: take it out of its faulty
      // pocket, if it was in one (ignored if Faulty Pockets isn't set up).
      let fromPocket = '';
      try {
        const { data: inPocket } = await supabase
          .from('faulty_pocket_items')
          .select('id, pocket_id, faulty_pockets(code, name)')
          .eq('imei', imeiToScan)
          .maybeSingle();
        if (inPocket) {
          await supabase.from('faulty_pocket_items').delete().eq('id', inPocket.id);
          await supabase.from('faulty_pocket_events').insert({ imei: imeiToScan, action: 'removed', from_pocket: inPocket.pocket_id });
          const fp: any = Array.isArray(inPocket.faulty_pockets) ? inPocket.faulty_pockets[0] : inPocket.faulty_pockets;
          fromPocket = fp ? ` · taken out of faulty pocket ${fp.code} "${fp.name}"` : ' · taken out of its faulty pocket';
        }
      } catch {}

      setScanMessage({
        type: 'success',
        text: `Successfully added IMEI ${imeiToScan} (${deviceRecord.model})${fromBox}${fromPocket}`,
      });

      await loadBoxItems(selectedBox.id);
      await fetchBoxes();
    } catch (err: any) {
      console.error('Scan error:', err.message);
      setScanMessage({ type: 'error', text: `Error: ${err.message}` });
    } finally {
      setScanning(false);
      focusInput();
    }
  };

  const focusInput = () => {
    if (inputRef.current) {
      inputRef.current.focus();
    }
  };

  const handleRemoveImei = async (imei: string) => {
    if (!confirm(`Are you sure you want to remove IMEI ${imei} from this box?`)) return;

    try {
      const { error } = await supabase.from('box_items').delete().eq('imei', imei);
      if (error) throw error;

      if (selectedBox) {
        await loadBoxItems(selectedBox.id);
        await fetchBoxes();
      }
    } catch (err: any) {
      alert('Failed to remove IMEI: ' + err.message);
    }
  };

  const handleCloseBox = async () => {
    if (!selectedBox) return;
    if (!confirm('Are you sure you want to close this box? Once closed, it cannot accept new IMEIs.')) return;

    try {
      const { data: { user } } = await supabase.auth.getUser();
      const { error } = await supabase
        .from('boxes')
        .update({
          status: 'CLOSED',
          closed_by: user?.id,
          closed_at: new Date().toISOString(),
        })
        .eq('id', selectedBox.id);

      if (error) throw error;

      alert('Box closed successfully.');
      setSelectedBox(null);
      await fetchBoxes();
    } catch (err: any) {
      alert('Failed to close box: ' + err.message);
    }
  };

  // Prints only the box sheet (barcode + device details) from a hidden
  // iframe, so the dashboard and sidebar never reach the printer.
  const handlePrintBox = () => {
    if (!selectedBox) return;
    const esc = (t: unknown) => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
    const groups = getGroupedSummary();
    const html = `<!doctype html><html><head><title>${esc(selectedBox.box_number)}</title><style>
      @page { size: A4; margin: 12mm }
      * { box-sizing: border-box } body { font-family: Arial, sans-serif; color: #000; margin: 0; font-size: 11px }
      .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #000; padding-bottom: 8px; margin-bottom: 12px }
      h1 { font-size: 22px; margin: 0 0 4px } .meta { font-size: 12px; line-height: 1.6 }
      .bc { text-align: center } .bc .bars { width: 75mm; height: 16mm } .bc .bars svg { width: 100%; height: 100% } .bc .code { font: bold 13px monospace; margin-top: 2px }
      h2 { font-size: 13px; margin: 14px 0 6px; border-bottom: 1px solid #000; padding-bottom: 3px }
      table { width: 100%; border-collapse: collapse } th, td { border: 1px solid #999; padding: 3px 5px; text-align: left } th { background: #eee }
      td.n { text-align: right } tr { page-break-inside: avoid } .total { margin-top: 10px; font-size: 14px; font-weight: bold; text-align: right }
    </style></head><body>
      <div class="head"><div><h1>BOX LABEL</h1><div class="meta">
        Grade: <b>${esc(boxItems.length ? boxGradeOf(boxItems) : selectedBox.grade)}</b><br>
        Phones: <b>${boxItems.length}</b><br>
        Status: ${esc(selectedBox.status)}<br>
        Created: ${esc(new Date(selectedBox.created_at).toLocaleString('en-GB'))}</div></div>
        <div class="bc"><div class="bars">${code128Svg(selectedBox.box_number)}</div><div class="code">${esc(selectedBox.box_number)}</div></div></div>
      <h2>Summary</h2><table><thead><tr><th>#</th><th>Model</th><th>Color</th><th>GB</th><th>Spec/Region</th><th>Grade</th><th class="n">Qty</th></tr></thead><tbody>
        ${groups.map((g, i) => `<tr><td>${i + 1}</td><td><b>${esc(g.model)}</b></td><td>${esc(g.color)}</td><td>${esc(gbLabel(g.gb))}</td><td>${esc(g.spec)}</td><td>${esc(g.grade)}</td><td class="n"><b>${g.count}</b></td></tr>`).join('')}
      </tbody></table>
      <div class="total">TOTAL PHONES: ${boxItems.length}</div>
    </body></html>`;
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.appendChild(frame);
    const doc = frame.contentDocument;
    if (!doc || !frame.contentWindow) { frame.remove(); return; }
    doc.open(); doc.write(html); doc.close();
    setTimeout(() => {
      frame.contentWindow?.focus();
      frame.contentWindow?.print();
      setTimeout(() => frame.remove(), 1000);
    }, 200);
  };

  const getGroupedSummary = () => {
    const groups: { [key: string]: { model: string; color: string; gb: string; spec: string; grade: string; count: number } } = {};

    boxItems.forEach((item) => {
      const key = `${item.model || 'Unknown'} - ${item.color || 'N/A'} - ${gbLabel(item.gb)} - ${item.spec || 'Standard'} - ${item.grade || '—'}`;
      if (!groups[key]) {
        groups[key] = {
          model: item.model || 'Unknown',
          color: item.color || 'N/A',
          gb: String(item.gb || 'N/A'),
          spec: item.spec || 'Standard',
          grade: item.grade || '—',
          count: 0,
        };
      }
      groups[key].count += 1;
    });

    return Object.values(groups);
  };

  return (
    <div className="p-6 max-w-7xl mx-auto">
      <div className="print:hidden">
        <div className="flex justify-between items-center mb-6">
          <h1 className="text-2xl font-bold flex items-center gap-2">
            📦 Box Builder
          </h1>
          {!selectedBox && (
            <div className="flex items-center gap-2">
            <Link
              href="/dashboard/box-builder/pockets"
              className="bg-amber-100 hover:bg-amber-200 text-amber-800 px-4 py-2 rounded-lg font-medium shadow-sm transition"
            >
              Faulty Pockets
            </Link>
            <button
              onClick={handleCreateNewBox}
              disabled={creating}
              className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg font-medium shadow transition disabled:opacity-50"
            >
              {creating ? 'Creating...' : '+ Create New Box'}
            </button>
            </div>
          )}
        </div>

        {selectedBox ? (
          <div className="bg-white rounded-xl shadow-md p-6 border border-gray-200">
            <div className="flex justify-between items-start border-b pb-4 mb-6">
              <div>
                <div className="flex items-center gap-3">
                  <h2 className="text-xl font-bold text-gray-900">{selectedBox.box_number}</h2>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${
                      selectedBox.status === 'OPEN'
                        ? 'bg-green-100 text-green-800'
                        : 'bg-gray-100 text-gray-800'
                    }`}
                  >
                    {selectedBox.status}
                  </span>
                </div>
                <p className="text-sm text-gray-500 mt-1">
                  Created: {new Date(selectedBox.created_at).toLocaleString()}
                  <span className="mx-2 text-gray-300">|</span>
                  Grade: <span className="font-semibold text-gray-800">{boxItems.length ? boxGradeOf(boxItems) : selectedBox.grade}</span>
                  <span className="mx-2 text-gray-300">|</span>
                  Phones: <span className="font-bold text-blue-600">{boxItems.length}</span>
                </p>
              </div>

              <div className="flex items-center gap-3">
                <button
                  onClick={() => setSelectedBox(null)}
                  className="px-3 py-1.5 whitespace-nowrap border border-gray-300 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50"
                >
                  ← Back to Boxes
                </button>
                <button
                  onClick={handlePrintBox}
                  className="px-3 py-1.5 whitespace-nowrap bg-gray-800 text-white rounded-lg text-sm font-medium hover:bg-gray-900 flex items-center gap-1.5"
                >
                  🖨️ Print Box
                </button>
                {selectedBox.status === 'OPEN' && (
                  <button
                    onClick={handleCloseBox}
                    className="px-3 py-1.5 whitespace-nowrap bg-red-600 text-white rounded-lg text-sm font-medium hover:bg-red-700"
                  >
                    Close Box
                  </button>
                )}
              </div>
            </div>

            {selectedBox.status === 'OPEN' && (
              <form onSubmit={handleScanSubmit} className="mb-6 bg-blue-50 p-4 rounded-xl border border-blue-100">
                <label className="block text-sm font-bold text-blue-900 mb-2">
                  Scan IMEI (Rapid Scanner)
                </label>
                <div className="flex gap-2">
                  <input
                    ref={inputRef}
                    type="text"
                    value={scanInput}
                    onChange={(e) => setScanInput(e.target.value)}
                    placeholder="Scan barcode or type IMEI and press Enter..."
                    disabled={scanning}
                    autoFocus
                    className="flex-1 border border-blue-300 rounded-lg px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-600 bg-white shadow-inner"
                  />
                  <button
                    type="submit"
                    disabled={scanning || !scanInput.trim()}
                    className="bg-blue-600 hover:bg-blue-700 text-white px-6 py-2.5 rounded-lg font-medium shadow transition disabled:opacity-50"
                  >
                    {scanning ? 'Adding...' : 'Add IMEI'}
                  </button>
                </div>
                {scanMessage && (
                  <div
                    className={`mt-3 p-3 rounded-lg text-sm font-medium ${
                      scanMessage.type === 'success'
                        ? 'bg-green-100 text-green-800 border border-green-200'
                        : 'bg-red-100 text-red-800 border border-red-200'
                    }`}
                  >
                    {scanMessage.text}
                  </div>
                )}
              </form>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b bg-gray-50 text-gray-600 text-xs uppercase tracking-wider">
                    <th className="p-3">#</th>
                    <th className="p-3">IMEI</th>
                    <th className="p-3">Model</th>
                    <th className="p-3">GB</th>
                    <th className="p-3">Color</th>
                    <th className="p-3">Spec</th>
                    <th className="p-3">Grade</th>
                    <th className="p-3">Status</th>
                    {selectedBox.status === 'OPEN' && <th className="p-3 text-right">Action</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200 text-sm">
                  {boxItems.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="text-center py-8 text-gray-400">
                        No devices scanned into this box yet.
                      </td>
                    </tr>
                  ) : (
                    boxItems.map((item, idx) => (
                      <tr key={item.id} className="hover:bg-gray-50">
                        <td className="p-3 text-gray-500 font-medium">{idx + 1}</td>
                        <td className="p-3 font-mono font-semibold text-gray-800">{item.imei}</td>
                        <td className="p-3 text-gray-700">{item.model || '—'}</td>
                        <td className="p-3 text-gray-700">{item.gb ? gbLabel(item.gb) : '—'}</td>
                        <td className="p-3 text-gray-700">{item.color || '—'}</td>
                        <td className="p-3 text-gray-700">{item.spec || '—'}</td>
                        <td className="p-3 font-semibold text-gray-800">{item.grade || '—'}</td>
                        <td className="p-3">
                          {item.lookupError ? (
                            <span className="text-red-600 font-semibold text-xs">⚠️ {item.lookupError}</span>
                          ) : (
                            <span className="bg-green-100 text-green-800 px-2 py-0.5 rounded text-xs font-semibold">
                              Added
                            </span>
                          )}
                        </td>
                        {selectedBox.status === 'OPEN' && (
                          <td className="p-3 text-right">
                            <button
                              onClick={() => handleRemoveImei(item.imei)}
                              className="text-red-600 hover:text-red-800 text-xs font-medium px-2 py-1 bg-red-50 hover:bg-red-100 rounded transition"
                            >
                              Remove
                            </button>
                          </td>
                        )}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div>
            <form onSubmit={handleFindBox} className="mb-4 flex flex-wrap items-center gap-2">
              <input
                value={findInput}
                onChange={(e) => setFindInput(e.target.value)}
                placeholder="Scan a box barcode to open any box (closed boxes too)..."
                className="flex-1 min-w-[260px] border border-gray-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <button type="submit" className="bg-gray-800 text-white px-4 py-2 rounded-lg text-sm font-medium">Open box</button>
              {findMessage && <span className="w-full text-sm text-red-600">{findMessage}</span>}
            </form>

            <h2 className="text-sm font-bold text-gray-600 uppercase mb-2">Open boxes ({openBoxes.length})</h2>
            {loading ? (
              <div className="text-center py-12 text-gray-500">Loading boxes...</div>
            ) : (
              <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b bg-gray-50 text-gray-600 text-xs uppercase tracking-wider">
                      <th className="p-3">Box Number</th>
                      <th className="p-3">Grade</th>
                      <th className="p-3">Phones</th>
                      <th className="p-3">Created By</th>
                      <th className="p-3">Created At</th>
                      <th className="p-3 text-right"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {openBoxes.length === 0 ? (
                      <tr><td colSpan={6} className="text-center py-8 text-gray-400">No open boxes.</td></tr>
                    ) : openBoxes.map((box) => (
                      <tr key={box.id} className="hover:bg-blue-50 cursor-pointer" onClick={() => openBoxDetail(box)}>
                        <td className="p-3 font-mono font-semibold text-gray-900">{box.box_number}</td>
                        <td className="p-3"><span className="bg-green-100 text-green-800 px-2 py-0.5 rounded text-xs font-semibold">{box.grade}</span></td>
                        <td className="p-3 font-semibold text-blue-600">{box.box_items?.[0]?.count ?? 0}</td>
                        <td className="p-3 text-gray-600">{box.profiles?.full_name || box.profiles?.email || 'User'}</td>
                        <td className="p-3 text-gray-600">{new Date(box.created_at).toLocaleString('en-GB')}</td>
                        <td className="p-3 text-right"><span className="text-blue-600 font-medium text-xs">Open &amp; Scan ➔</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

    </div>
  );
}