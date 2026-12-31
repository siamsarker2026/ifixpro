import { NextResponse, type NextRequest } from 'next/server'
import { getCallerAccess, supabaseAdmin } from '@/lib/serverAccess'
import { canAccessModule } from '@/lib/modules'
import { saveRepairOtherWork } from '@/lib/repairOtherWork'

export async function GET(request: NextRequest) {
  const access = await getCallerAccess(request)
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  if (!canAccessModule(access.modules, 'reports/requests')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const { searchParams } = new URL(request.url)
  const stockDate = searchParams.get('date') || ''
  const prevDate = searchParams.get('prev') || ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(stockDate) || !/^\d{4}-\d{2}-\d{2}$/.test(prevDate)) {
    return NextResponse.json({ error: 'Invalid stock dates' }, { status: 400 })
  }

  const prevStart = new Date(`${prevDate}T00:00:00+04:00`)
  const prevEnd = new Date(prevStart.getTime() + 86_400_000)
  const [today, previous, previousAssignedItems, previousReceivedItems] = await Promise.all([
    supabaseAdmin.from('daily_technician_stock').select('*').eq('stock_date', stockDate),
    supabaseAdmin.from('daily_technician_stock').select('*').eq('stock_date', prevDate),
    supabaseAdmin
      .from('repair_request_items')
      .select('technician_id,created_at,received_at,current_status')
      .gte('created_at', prevStart.toISOString())
      .lt('created_at', prevEnd.toISOString()),
    supabaseAdmin
      .from('repair_request_items')
      .select('technician_id,created_at,received_at,current_status')
      .gte('received_at', prevStart.toISOString())
      .lt('received_at', prevEnd.toISOString()),
  ])
  const error = today.error || previous.error || previousAssignedItems.error || previousReceivedItems.error
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({
    today: today.data || [],
    previous: previous.data || [],
    previousAssignedItems: previousAssignedItems.data || [],
    previousReceivedItems: previousReceivedItems.data || [],
  })
}

export async function POST(request: NextRequest) {
  const access = await getCallerAccess(request)
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  if (!canAccessModule(access.modules, 'reports/requests')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  let body: {
    action?: unknown
    stockRecordId?: unknown
    technicianId?: unknown
    stockDate?: unknown
    physicalVerified?: unknown
    openingPending?: unknown
    newlyGiven?: unknown
    closingPending?: unknown
    otherWork?: unknown
  }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  if (body.action === 'lock') {
    const stockDate = typeof body.stockDate === 'string' ? body.stockDate : ''
    if (!/^\d{4}-\d{2}-\d{2}$/.test(stockDate)) {
      return NextResponse.json({ error: 'Invalid stock date' }, { status: 400 })
    }
    const { error } = await supabaseAdmin
      .from('daily_technician_stock')
      .update({ locked_at: new Date().toISOString() })
      .eq('stock_date', stockDate)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ success: true })
  }

  const technicianId = typeof body.technicianId === 'string' ? body.technicianId : ''
  const stockDate = typeof body.stockDate === 'string' ? body.stockDate : ''
  if (!technicianId || !/^\d{4}-\d{2}-\d{2}$/.test(stockDate)) {
    return NextResponse.json({ error: 'Invalid technician or stock date' }, { status: 400 })
  }

  const locked = await supabaseAdmin
    .from('daily_technician_stock')
    .select('locked_at')
    .eq('stock_date', stockDate)
    .not('locked_at', 'is', null)
    .limit(1)
  if (locked.error) return NextResponse.json({ error: locked.error.message }, { status: 500 })
  if ((locked.data || []).length > 0) {
    return NextResponse.json({ error: 'This day is locked' }, { status: 409 })
  }

  if (body.action === 'other_work') {
    if (typeof body.otherWork !== 'string' || body.otherWork.length > 300) {
      return NextResponse.json({ error: 'Remarks must be 300 characters or fewer' }, { status: 400 })
    }

    const result = await saveRepairOtherWork(supabaseAdmin, technicianId, stockDate, body.otherWork)
    if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status })
    return NextResponse.json({ record: result.record })
  }

  const verifiedAt = body.physicalVerified ? new Date().toISOString() : null
  const values = {
    physical_verified: Boolean(body.physicalVerified),
    verified_at: verifiedAt,
    opening_pending: Number(body.openingPending) || 0,
    newly_given: Number(body.newlyGiven) || 0,
    closing_pending: Number(body.closingPending) || 0,
  }

  let recordId = typeof body.stockRecordId === 'string' ? body.stockRecordId : ''
  if (typeof body.stockRecordId === 'string' && body.stockRecordId) {
    const existingRecord = await supabaseAdmin
      .from('daily_technician_stock')
      .select('id')
      .eq('id', body.stockRecordId)
      .eq('technician_id', technicianId)
      .eq('stock_date', stockDate)
      .limit(1)
    if (existingRecord.error) return NextResponse.json({ error: existingRecord.error.message }, { status: 500 })
    if ((existingRecord.data || []).length !== 1) {
      return NextResponse.json({ error: 'Stock record not found' }, { status: 404 })
    }
    const { error } = await supabaseAdmin
      .from('daily_technician_stock')
      .update(values)
      .eq('id', body.stockRecordId)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  } else {
    const existing = await supabaseAdmin
      .from('daily_technician_stock')
      .select('id')
      .eq('technician_id', technicianId)
      .eq('stock_date', stockDate)
      .limit(1)
    if (existing.error) return NextResponse.json({ error: existing.error.message }, { status: 500 })

    if ((existing.data || []).length > 0) {
      recordId = existing.data![0].id
      const { error } = await supabaseAdmin
        .from('daily_technician_stock')
        .update(values)
        .eq('id', existing.data![0].id)
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    } else {
      const inserted = await supabaseAdmin
        .from('daily_technician_stock')
        .insert({ technician_id: technicianId, stock_date: stockDate, ...values })
        .select('id')
        .single()
      if (inserted.error) return NextResponse.json({ error: inserted.error.message }, { status: 500 })
      recordId = inserted.data.id
    }
  }

  return NextResponse.json({
    success: true,
    record: { id: recordId, technician_id: technicianId, stock_date: stockDate, locked_at: null, ...values },
  })
}
