type OpeningItem = {
  technician_id: string | null
  created_at: string
  received_at: string | null
}

export function openingCountsByTechnician(items: OpeningItem[], startMs: number): Map<string, number> {
  const counts = new Map<string, number>()
  for (const item of items) {
    if (!item.technician_id || !(new Date(item.created_at).getTime() < startMs)) continue
    if (item.received_at && !(new Date(item.received_at).getTime() >= startMs)) continue
    counts.set(item.technician_id, (counts.get(item.technician_id) || 0) + 1)
  }
  return counts
}

export function reportOpening(locked: boolean, saved: number | null, actual: number): number {
  return locked ? (saved ?? 0) : actual
}

export function reportGiven(locked: boolean, saved: number | null, actual: number): number {
  return locked ? (saved ?? 0) : actual
}

export function isStockVerificationCurrent(
  stock: { physical_verified: boolean | null; locked_at: string | null; opening_pending: number; newly_given: number; closing_pending: number },
  opening: number,
  given: number,
  pending: number
): boolean {
  return !!stock.physical_verified && (!!stock.locked_at || (
    stock.opening_pending === opening &&
    stock.newly_given === given &&
    stock.closing_pending === pending
  ))
}

export async function fetchReportPages<T, E>(
  getPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: E | null }>
): Promise<{ data: T[]; error: E | Error | null }> {
  const items: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await getPage(from, from + 999)
    if (error) return { data: [], error }
    if (!data) return { data: [], error: new Error('Repair report returned no page data.') }
    items.push(...data)
    if (data.length < 1000) return { data: items, error: null }
  }
}
