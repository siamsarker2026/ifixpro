import { NextResponse, type NextRequest } from 'next/server'
import { canAccessModule } from '@/lib/modules'
import { isManualGlassStatus, validGlassWorkDate } from '@/lib/glassEfficiency'
import { getCallerAccess, supabaseAdmin } from '@/lib/serverAccess'

export async function GET(request: NextRequest) {
  const access = await getCallerAccess(request)
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  if (!canAccessModule(access.modules, 'reports/efficiency')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const date = request.nextUrl.searchParams.get('date') || ''
  if (!validGlassWorkDate(date)) return NextResponse.json({ error: 'Invalid work date' }, { status: 400 })

  const rows: { technician_id: string; status: string; quantity: number }[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin.from('glass_manual_efficiency')
      .select('technician_id,status,quantity')
      .eq('work_date', date)
      .order('technician_id').order('status')
      .range(from, from + 999)
    if (error) return NextResponse.json({ error: `Could not load Glass manual quantities: ${error.message}` }, { status: 500 })
    rows.push(...(data || []))
    if (!data || data.length < 1000) break
  }
  return NextResponse.json({ rows })
}

export async function PUT(request: NextRequest) {
  const access = await getCallerAccess(request)
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  if (!canAccessModule(access.modules, 'reports/efficiency')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  let body: { technicianId?: unknown; date?: unknown; status?: unknown; quantity?: unknown }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }
  if (!body || typeof body.technicianId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.technicianId) ||
      typeof body.date !== 'string' || !validGlassWorkDate(body.date) ||
      typeof body.status !== 'string' || !isManualGlassStatus(body.status) ||
      typeof body.quantity !== 'number' || !Number.isInteger(body.quantity) || body.quantity < 0 || body.quantity > 2147483647) {
    return NextResponse.json({ error: 'Invalid technician, date, service or quantity' }, { status: 400 })
  }

  const { data: technician, error: technicianError } = await supabaseAdmin
    .from('technicians_vendors').select('id').eq('id', body.technicianId).eq('type', 'glass').maybeSingle()
  if (technicianError) return NextResponse.json({ error: technicianError.message }, { status: 500 })
  if (!technician) return NextResponse.json({ error: 'Glass technician not found' }, { status: 404 })

  const { error } = await supabaseAdmin.from('glass_manual_efficiency').upsert({
    technician_id: body.technicianId,
    work_date: body.date,
    status: body.status,
    quantity: body.quantity,
    updated_by: access.userId,
    updated_at: new Date().toISOString()
  }, { onConflict: 'technician_id,work_date,status' })
  if (error) return NextResponse.json({ error: `Could not save Glass manual quantity: ${error.message}` }, { status: 500 })
  return NextResponse.json({ success: true })
}
