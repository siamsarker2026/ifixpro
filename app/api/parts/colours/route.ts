import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getCallerAccess } from '@/lib/serverAccess'
import { canAccessModule } from '@/lib/modules'

// GET /api/parts/colours
// Colours each model comes in, taken from Stock Master (device_master), so the
// Parts Inventory colour list for "iPhone 14" offers only iPhone 14 colours.
// Returns { colours: { "iPhone 14": ["Midnight", "Starlight", ...] } }, most
// common colour first. Kept in memory for 10 minutes.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const TTL_MS = 10 * 60_000
let cache: { at: number; colours: Record<string, string[]> } | null = null

// "SIERRA BLUE" -> "Sierra Blue"
const tidy = (c: string) => c.trim().toLowerCase().replace(/\b\w/g, ch => ch.toUpperCase())
const JUNK = new Set(['', 'na', 'n/a', 'null', 'unknown', '-'])

async function load(): Promise<Record<string, string[]>> {
  const db = createClient(
    process.env.NEXT_PUBLIC_MASTER_SUPABASE_URL!,
    process.env.MASTER_SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
  const counts = new Map<string, Map<string, number>>()
  const add = (rawModel: unknown, rawColour: unknown, n: number) => {
    const model = String(rawModel || '').trim().toLowerCase()
    const colour = String(rawColour || '').trim()
    if (!model || JUNK.has(colour.toLowerCase())) return
    const m = counts.get(model) || new Map<string, number>()
    const c = tidy(colour)
    m.set(c, (m.get(c) || 0) + n)
    counts.set(model, m)
  }

  // Fast path: grouped in the database (master-scaling.sql), ~100 rows
  const grouped = await db.rpc('model_colours')
  if (!grouped.error && Array.isArray(grouped.data)) {
    for (const r of grouped.data as { model: string; color: string; devices: number }[]) add(r.model, r.color, Number(r.devices) || 0)
    return finish(counts)
  }

  // Fallback until that SQL is run: read every device
  for (let from = 0; from < 200_000; from += 1000) {
    const { data, error } = await db.from('device_master').select('model,color').order('id').range(from, from + 999)
    if (error) throw new Error(error.message)
    for (const r of data || []) add(r.model, r.color, 1)
    if (!data || data.length < 1000) break
  }
  return finish(counts)
}

function finish(counts: Map<string, Map<string, number>>) {
  const out: Record<string, string[]> = {}
  counts.forEach((m, model) => {
    out[model] = [...m].sort((a, b) => b[1] - a[1]).map(([c]) => c)
  })
  return out
}

export async function GET(request: NextRequest) {
  const access = await getCallerAccess(request)
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  if (!canAccessModule(access.modules, 'parts')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  try {
    if (!cache || Date.now() - cache.at > TTL_MS) cache = { at: Date.now(), colours: await load() }
    return NextResponse.json({ colours: cache.colours })
  } catch (err: unknown) {
    console.error('parts colours: read failed', err instanceof Error ? err.message : err)
    return NextResponse.json({ colours: {} })
  }
}
