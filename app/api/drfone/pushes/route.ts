import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getCallerAccess } from '@/lib/serverAccess'
import { canAccessModule } from '@/lib/modules'

// GET /api/drfone/pushes?date=YYYY-MM-DD
// For the Dr.Fone Pushes page: daily counts, the push log for one day, and the
// devices those pushes wrote. Days are Dubai days (UTC+4, no daylight saving).

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const TZ = '+04:00'
const DAY_MS = 86_400_000

function master() {
  return createClient(
    process.env.NEXT_PUBLIC_MASTER_SUPABASE_URL!,
    process.env.MASTER_SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

// Today's date in Dubai as YYYY-MM-DD
function dubaiToday() {
  return new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10)
}
const dayStart = (d: string) => new Date(`${d}T00:00:00${TZ}`)

const SUMMARY_CACHE_MS = 5 * 60_000
const RECENT_LOG_LIMIT = 50
const LATEST = 20   // newest devices shown for a day

const summaryCache = new Map<string, { at: number; data: unknown }>()
const summaryInflight = new Map<string, Promise<any>>()

async function summary(db: ReturnType<typeof master>, range: { p_from: string; p_to: string }) {
  const key = `${range.p_from}|${range.p_to}`
  const cached = summaryCache.get(key)
  if (cached && Date.now() - cached.at < SUMMARY_CACHE_MS) return { data: cached.data, error: null }
  let pending = summaryInflight.get(key)
  if (!pending) {
    pending = Promise.resolve(db.rpc('drfone_push_summary', range))
    summaryInflight.set(key, pending)
  }
  const result = await pending
  summaryInflight.delete(key)
  if (!result.error) summaryCache.set(key, { at: Date.now(), data: result.data })
  return result
}

export async function GET(request: NextRequest) {
  const today = dubaiToday()
  const asked = new URL(request.url).searchParams.get('date') || today
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asked) || isNaN(dayStart(asked).getTime())) {
    return NextResponse.json({ error: 'Invalid date' }, { status: 400 })
  }

  // Check the caller and read the data at the same time (the access check
  // is a few network round trips); nothing is sent unless access is allowed.
  const dataP = build(today, asked)
  dataP.catch(() => {}) // a denied caller never awaits it
  const access = await getCallerAccess(request)
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  if (!canAccessModule(access.modules, 'stock-master')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  return dataP
}

async function build(today: string, asked: string): Promise<NextResponse> {
  const db = master()
  const todayStart = dayStart(today).getTime()
  const iso = (t: number) => new Date(t).toISOString()
  const from = dayStart(asked).getTime()
  const range = (a: number, b: number) => ({ p_from: iso(a), p_to: iso(b) })

  // All counting happens in the database (docs/drfone-push-stats.sql), so the
  // numbers are complete however many pushes there are.
  const [tdy, yst, wk, day, stations, last, recent] = await Promise.all([
    summary(db, range(todayStart, todayStart + DAY_MS)),
    summary(db, range(todayStart - DAY_MS, todayStart)),
    summary(db, range(todayStart - 6 * DAY_MS, todayStart + DAY_MS)),
    summary(db, range(from, from + DAY_MS)),
    db.rpc('drfone_push_stations', range(from, from + DAY_MS)),
    db.from('drfone_push_log').select('created_at').eq('status', 200).eq('dry_run', false).order('created_at', { ascending: false }).limit(1),
    db.from('drfone_push_log').select('created_at,imeis').eq('status', 200).eq('dry_run', false)
      .gte('created_at', iso(from)).lt('created_at', iso(from + DAY_MS))
      .order('created_at', { ascending: false }).limit(RECENT_LOG_LIMIT),
  ])

  // The latest few devices pushed that day, newest first, each IMEI once
  const pushedAt = new Map<string, string>()
  for (const l of (recent.data || []) as { created_at: string; imeis: string[] }[]) {
    for (const i of l.imeis || []) if (pushedAt.size < LATEST && !pushedAt.has(i)) pushedAt.set(i, l.created_at)
  }
  let latest: any[] = []
  if (pushedAt.size) {
    const { data } = await db.from('device_master')
      .select('imei,serial,model,gb,color,carrier,grade,tester_name,test_time,battery_health,fail,customer_name,invoice_no,comments,created_at')
      .in('imei', [...pushedAt.keys()])
    latest = (data || []).map(d => ({
      ...d,
      pushed_at: pushedAt.get(d.imei),
      is_new: Math.abs(new Date(d.created_at).getTime() - new Date(pushedAt.get(d.imei)!).getTime()) < 120_000,
      is_test: /0{8,}/.test(d.imei) || /^ABCDEFGH/i.test(String(d.serial || '')),
    }))
      .sort((a, b) => String(b.pushed_at).localeCompare(String(a.pushed_at)))
  }

  const err = [tdy, yst, wk, day, stations, last, recent].find(r => r.error)?.error
  if (err) {
    if (/drfone_push_log/.test(err.message)) return NextResponse.json({ setupNeeded: 'log' })
    if (/drfone_push_(summary|stations)|function/i.test(err.message)) return NextResponse.json({ setupNeeded: 'stats' })
    console.error('drfone pushes: read failed', err.message)
    return NextResponse.json({ error: 'Database error' }, { status: 500 })
  }

  return NextResponse.json({
    date: asked,
    today,
    stats: { today: tdy.data, yesterday: yst.data, week: wk.data, day: day.data },
    stations: stations.data || [],
    lastPushAt: last.data?.[0]?.created_at || null,
    latest,
  })
}
