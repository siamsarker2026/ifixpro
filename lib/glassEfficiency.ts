export const GLASS_STATUSES = ['Closed', 'Open', 'Clay Done', 'Water Tape Remove Done'] as const
export const MANUAL_GLASS_STATUSES = ['Open', 'Clay Done', 'Water Tape Remove Done'] as const
export type ManualGlassStatus = typeof MANUAL_GLASS_STATUSES[number]

export function isManualGlassStatus(value: string): value is ManualGlassStatus {
  return MANUAL_GLASS_STATUSES.some(status => status === value)
}

export function parseGlassManualQuantity(value: string): number | null {
  const text = value.trim()
  if (!text) return 0
  if (!/^\d+$/.test(text)) return null
  const quantity = Number(text)
  return Number.isSafeInteger(quantity) && quantity <= 2147483647 ? quantity : null
}

export function validGlassWorkDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export function glassCountsWithManual(
  scanned: Record<string, number>,
  manual: Partial<Record<ManualGlassStatus, number>>
): Record<string, number> {
  return Object.fromEntries(GLASS_STATUSES.map(status => [
    status,
    (scanned[status] || 0) + (isManualGlassStatus(status) ? (manual[status] || 0) : 0)
  ]))
}
