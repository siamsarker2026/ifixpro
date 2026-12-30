export type PendingRepairItem = {
  id: string
  imei: string
  model: string | null
  created_at: string
  technician_id: string
  service_ids: string[] | null
}

export function pendingClearCutoff(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Choose a valid date.')
  const parsed = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error('Choose a valid date.')
  }
  return new Date(parsed.getTime() + 20 * 60 * 60 * 1000).toISOString()
}

export function groupPendingRepairs(items: PendingRepairItem[]) {
  const groups = new Map<string, { technicianId: string; serviceIds: string[] | null; ids: string[] }>()
  for (const item of items) {
    const key = JSON.stringify([item.technician_id, item.service_ids])
    let group = groups.get(key)
    if (!group) {
      group = { technicianId: item.technician_id, serviceIds: item.service_ids, ids: [] }
      groups.set(key, group)
    }
    group.ids.push(item.id)
  }
  return [...groups.values()]
}

export async function deletePreviewedPendingRepairs(
  db: SupabaseClient,
  items: PendingRepairItem[],
  cutoff: string,
  deletedIds: Set<string>,
) {
  for (const group of groupPendingRepairs(items)) {
    for (let offset = 0; offset < group.ids.length; offset += 200) {
      const ids = group.ids.slice(offset, offset + 200)
      let query = db.from('repair_request_items')
        .delete()
        .in('id', ids)
        .eq('technician_id', group.technicianId)
        .is('received_at', null)
        .or(PENDING_STATUSES)
        .lt('created_at', cutoff)
      query = group.serviceIds === null
        ? query.is('service_ids', null)
        : query.filter('service_ids', 'eq', `{${group.serviceIds.join(',')}}`)
      const { data, error } = await query.select('id')
      if (error) throw new Error(error.message)
      for (const item of data || []) deletedIds.add(item.id)
      if ((data || []).length !== ids.length) {
        throw new Error('Some requests changed or were no longer accessible. Preview again before continuing.')
      }
    }
  }
}
import type { SupabaseClient } from '@supabase/supabase-js'

export const PENDING_STATUSES = 'current_status.ilike.Assigned,current_status.ilike.Pending,current_status.ilike.Queued'

