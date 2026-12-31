import { NextResponse, type NextRequest } from 'next/server'
import { canAccessModule } from '@/lib/modules'
import { fetchReportPages } from '@/lib/repairReport'
import { getCallerAccess, supabaseAdmin } from '@/lib/serverAccess'

export async function GET(request: NextRequest) {
  const access = await getCallerAccess(request)
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  if (!canAccessModule(access.modules, 'reports/efficiency')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const date = request.nextUrl.searchParams.get('date') || ''
  const parsed = new Date(`${date}T00:00:00Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000-') ||
      !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return NextResponse.json({ error: 'Invalid work date' }, { status: 400 })
  }

  const { data, error } = await fetchReportPages((from, to) => supabaseAdmin
    .from('daily_technician_stock')
    .select('technician_id,other_work')
    .eq('stock_date', date)
    .not('other_work', 'is', null)
    .order('id')
    .range(from, to))
  if (error) return NextResponse.json({ error: `Could not load other work: ${error.message}` }, { status: 500 })
  return NextResponse.json({ rows: data })
}
