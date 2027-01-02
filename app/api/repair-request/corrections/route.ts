import { NextResponse, type NextRequest } from 'next/server'
import { getCallerAccess, supabaseAdmin } from '@/lib/serverAccess'
import { canAccessModule } from '@/lib/modules'
import { correctionImeis, correctionStart, latestCorrectionItems, type RepairCorrectionItem } from '@/lib/repairCorrections'

export async function POST(request: NextRequest) {
  const access = await getCallerAccess(request)
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  if (!canAccessModule(access.modules, 'repair-request')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  let body: Record<string, unknown>
  let start: string
  let imeis: string[]
  try {
    body = await request.json()
    if (!body || typeof body !== 'object' || typeof body.imeis !== 'string' ||
      !['transfer', 'services'].includes(String(body.mode)) || !['preview', 'save'].includes(String(body.action))) {
      throw new Error('Invalid correction request.')
    }
    if (body.mode === 'transfer') {
      if (typeof body.date !== 'string' || typeof body.source !== 'string' || !body.source) throw new Error('Choose date and current technician.')
      start = correctionStart(body.date)
    } else {
      start = ''
    }
    imeis = correctionImeis(body.imeis)
    if (body.mode === 'services' && imeis.length !== 1) throw new Error('Service change accepts one IMEI at a time.')
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Invalid correction request.' }, { status: 400 })
  }
  if (body.action === 'save') {
    if (!Array.isArray(body.items) || body.items.length !== imeis.length) {
      return NextResponse.json({ error: 'Preview every IMEI before saving.' }, { status: 400 })
    }
    const { data, error } = await supabaseAdmin.rpc('correct_repair_requests', {
      p_mode: body.mode,
      p_source: body.mode === 'transfer' ? body.source : null,
      p_destination: body.mode === 'transfer' ? body.destination : null,
      p_start: body.mode === 'transfer' ? start : null,
      p_imeis: imeis,
      p_items: body.items,
      p_services: body.mode === 'services' ? body.serviceIds : null,
    })
    if (error) return NextResponse.json({
      error: error.code === 'PGRST202'
        ? 'Corrections are not installed yet. Run scripts/repair-request-corrections.sql in this app database first.'
        : error.message,
    }, { status: 409 })
    return NextResponse.json({ count: data })
  }

  const items: RepairCorrectionItem[] = []
  for (let offset = 0; offset < imeis.length; offset += 100) {
    for (let page = 0; ; page += 500) {
      const { data, error } = await supabaseAdmin.from('repair_request_items')
        .select('id,imei,model,technician_id,service_ids,current_status,created_at,received_at')
        .in('imei', imeis.slice(offset, offset + 100))
        .order('created_at', { ascending: false }).order('id', { ascending: false })
        .range(page, page + 499)
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
      items.push(...(body.mode === 'transfer'
        ? data.filter(item => item.technician_id === body.source && item.created_at >= start)
        : data))
      if (data.length < 500) break
    }
  }
  const latest = latestCorrectionItems(items)
  return NextResponse.json({ items: latest, missing: imeis.filter(imei => !latest.some(item => item.imei === imei)) })
}
