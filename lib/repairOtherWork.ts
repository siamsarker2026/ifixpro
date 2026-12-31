import type { SupabaseClient } from '@supabase/supabase-js'

export function otherWorkByTechnician(rows: unknown): Record<string, string> {
  if (!Array.isArray(rows)) throw new Error('Invalid other work response')
  const result: Record<string, string> = {}
  for (const row of rows) {
    if (!row || typeof row.technician_id !== 'string' || typeof row.other_work !== 'string') {
      throw new Error('Invalid other work record')
    }
    if (row.other_work.trim()) result[row.technician_id] = row.other_work.trim()
  }
  return result
}

export async function saveRepairOtherWork(
  db: SupabaseClient,
  technicianId: string,
  stockDate: string,
  text: string
) {
  const technician = await db.from('technicians_vendors')
    .select('id')
    .eq('id', technicianId)
    .in('type', ['repair', 'vendor'])
    .maybeSingle()
  if (technician.error) return { error: technician.error.message, status: 500 } as const
  if (!technician.data) return { error: 'Technician not found', status: 404 } as const

  const existing = await db.from('daily_technician_stock')
    .select('id')
    .eq('technician_id', technicianId)
    .eq('stock_date', stockDate)
    .maybeSingle()
  if (existing.error) return { error: existing.error.message, status: 500 } as const

  const otherWork = text.trim() || null
  if (existing.data) {
    const updated = await db.from('daily_technician_stock')
      .update({ other_work: otherWork })
      .eq('id', existing.data.id)
      .eq('technician_id', technicianId)
      .eq('stock_date', stockDate)
      .is('locked_at', null)
      .select('*')
      .maybeSingle()
    if (updated.error) return { error: updated.error.message, status: 500 } as const
    if (!updated.data) return { error: 'Stock record changed or day is locked; please refresh', status: 409 } as const
    return { record: updated.data } as const
  }

  const inserted = await db.from('daily_technician_stock')
    .insert({ technician_id: technicianId, stock_date: stockDate, other_work: otherWork })
    .select('*')
    .single()
  if (inserted.error) return { error: inserted.error.message, status: 500 } as const
  return { record: inserted.data } as const
}
