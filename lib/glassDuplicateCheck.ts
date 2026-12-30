type GlassHistoryRow = {
  current_status: string | null
  service_ids: string[] | null
}

export function glassScanDecision(rows: GlassHistoryRow[], status: string, serviceId: string): 'pending' | 'duplicate' | 'clear' {
  if (rows.some(row => ['assigned', 'pending', 'queued'].includes(String(row.current_status || '').trim().toLowerCase()))) {
    return 'pending'
  }
  if (rows.some(row =>
    String(row.current_status || '').trim() === status && (row.service_ids || []).includes(serviceId)
  )) {
    return 'duplicate'
  }
  return 'clear'
}
