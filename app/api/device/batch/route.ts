import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getCallerAccess } from '@/lib/serverAccess'

// POST /api/device/batch  { imeis: ["...", ...] }  (max 2000)
// Device details for many IMEIs from Stock Master in one call, for pages that
// list a lot of phones (Box Builder). Answers { devices: { imei: {...} } };
// IMEIs not in Stock Master are left out.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX = 2000
const COLUMNS = 'imei,model,gb,color,region_code,grade,carrier,fail,battery_health,battery_pct,is_fail'

export async function POST(request: NextRequest) {
  const access = await getCallerAccess(request)
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })

  const body = await request.json().catch(() => null)
  const imeis: string[] = Array.isArray(body?.imeis)
    ? [...new Set<string>(body.imeis.map((i: unknown) => String(i).trim()).filter((i: string) => /^\d{15}$/.test(i)))]
    : []
  if (imeis.length > MAX) return NextResponse.json({ error: `Max ${MAX} IMEIs` }, { status: 400 })

  const db = createClient(
    process.env.NEXT_PUBLIC_MASTER_SUPABASE_URL!,
    process.env.MASTER_SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
  const devices: Record<string, Record<string, unknown>> = {}
  for (let i = 0; i < imeis.length; i += 200) {
    const { data, error } = await db.from('device_master').select(COLUMNS).in('imei', imeis.slice(i, i + 200))
    if (error) {
      console.error('device batch: lookup failed', error.message)
      return NextResponse.json({ error: 'Database error' }, { status: 500 })
    }
    for (const d of (data || []) as unknown as Record<string, unknown>[]) devices[String(d.imei)] = d
  }
  return NextResponse.json({ devices })
}
