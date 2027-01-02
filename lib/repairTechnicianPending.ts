import type { SupabaseClient } from '@supabase/supabase-js'
import type { PendingRepairItem } from './repairPendingClear'

export async function fetchTechnicianPending(db: SupabaseClient, technicianId: string, pendingStatuses: string): Promise<PendingRepairItem[]> {
  const items: PendingRepairItem[] = []
  let after: string | null = null
  while (true) {
    let query = db.from('repair_request_items')
      .select('id,imei,model,created_at,technician_id,service_ids')
      .eq('technician_id', technicianId)
      .is('received_at', null)
      .or(pendingStatuses)
      .order('id')
      .limit(500)
    if (after) query = query.gt('id', after)
    const { data, error } = await query
    if (error) throw new Error(error.message)
    if (!data) throw new Error('Pending phone data was not returned.')
    const page: PendingRepairItem[] = data
    items.push(...page)
    if (page.length < 500) break
    after = page[page.length - 1].id
  }
  return items.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
}
