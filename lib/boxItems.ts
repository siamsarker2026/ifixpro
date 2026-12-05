import { supabase } from '@/lib/supabase'

// Takes a phone out of whatever box holds it (open or closed). A CLOSED box
// left with no phones is deleted. Returns the box it came from, or null.
export async function removeImeiFromBox(imei: string): Promise<{ box_number: string; status: string; deleted: boolean } | null> {
  const { data: row } = await supabase
    .from('box_items')
    .select('id, box_id, boxes(box_number, status)')
    .eq('imei', imei)
    .maybeSingle()
  if (!row) return null
  const { error } = await supabase.from('box_items').delete().eq('id', row.id)
  if (error) throw new Error(error.message)
  const bx: any = Array.isArray(row.boxes) ? row.boxes[0] : row.boxes
  const deleted = await deleteClosedBoxIfEmpty(row.box_id, bx?.status)
  return { box_number: bx?.box_number || '', status: bx?.status || '', deleted }
}

export async function deleteClosedBoxIfEmpty(boxId: string, status?: string): Promise<boolean> {
  if (status !== 'CLOSED') return false
  const { count } = await supabase.from('box_items').select('id', { count: 'exact', head: true }).eq('box_id', boxId)
  if (count !== 0) return false
  const { data, error } = await supabase.from('boxes').delete().eq('id', boxId).select('id')
  if (error) { console.error('Could not delete empty box:', error.message); return false }
  return (data?.length ?? 0) > 0
}
