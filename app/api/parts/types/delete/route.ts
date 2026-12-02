import { NextResponse, type NextRequest } from 'next/server'
import { getCallerAccess, supabaseAdmin } from '@/lib/serverAccess'
import { canAccessModule } from '@/lib/modules'

// POST /api/parts/types/delete  { id }
// Removes a part type from Parts Inventory.
//   Never used (no stock, no history, no returns) -> deleted for good.
//   Used before -> hidden (is_active = false), so its history stays intact.
//   Still in stock -> refused until the count is 0.
// Answers { result: 'deleted' | 'hidden' }.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function POST(request: NextRequest) {
  const access = await getCallerAccess(request)
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  if (!canAccessModule(access.modules, 'parts')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const body = await request.json().catch(() => null)
  const id = String(body?.id || '')
  if (!UUID.test(id)) return NextResponse.json({ error: 'Invalid part' }, { status: 400 })

  const db = supabaseAdmin
  const { data: part } = await db.from('parts_types').select('id, name').eq('id', id).maybeSingle()
  if (!part) return NextResponse.json({ error: 'Part not found' }, { status: 404 })

  const [stock, moves, rets] = await Promise.all([
    db.from('parts_stock').select('qty').eq('type_id', id),
    db.from('parts_movements').select('id', { count: 'exact', head: true }).eq('type_id', id),
    db.from('parts_returns').select('id', { count: 'exact', head: true }).eq('type_id', id),
  ])
  if (stock.error || moves.error || rets.error) {
    return NextResponse.json({ error: 'Could not check the part' }, { status: 500 })
  }
  const inStock = (stock.data || []).reduce((a, r: { qty: number }) => a + (r.qty || 0), 0)
  // Stock on hand would vanish from view: ask for it to be cleared first
  if (inStock > 0) {
    return NextResponse.json(
      { error: `"${part.name}" still has ${inStock} in stock. Set its count to 0 first (Fix count), then delete it.` },
      { status: 409 }
    )
  }
  const used = (moves.count || 0) > 0 || (rets.count || 0) > 0

  if (used) {
    const { error } = await db.from('parts_types').update({ is_active: false }).eq('id', id)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ result: 'hidden' })
  }

  // Leftover empty rows (e.g. a minimum set with no stock) would block the delete
  await db.from('parts_stock_colour').delete().eq('type_id', id) // table may not exist; ignore
  const del = await db.from('parts_stock').delete().eq('type_id', id)
  if (del.error) return NextResponse.json({ error: del.error.message }, { status: 500 })
  const { error } = await db.from('parts_types').delete().eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ result: 'deleted' })
}
