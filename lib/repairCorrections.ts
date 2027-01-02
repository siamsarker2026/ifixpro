export type RepairCorrectionItem = {
  id: string
  imei: string
  model: string | null
  technician_id: string
  service_ids: string[] | null
  current_status: string | null
  created_at: string
  received_at: string | null
}

export function correctionStart(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Choose a valid start date.')
  const parsed = new Date(`${date}T00:00:00Z`)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error('Choose a valid start date.')
  }
  return new Date(parsed.getTime() - 4 * 60 * 60 * 1000).toISOString()
}

export function correctionImeis(text: string): string[] {
  const imeis = [...new Set(text.trim().split(/[\s,;]+/).filter(Boolean))]
  if (!imeis.length || imeis.length > 500) throw new Error('Enter between 1 and 500 IMEIs.')
  if (imeis.some(imei => !/^(?:\d{15}|\d{1,6})$/.test(imei))) {
    throw new Error('Use 15-digit IMEIs or existing 1-6 digit phone numbers.')
  }
  return imeis
}

export function latestCorrectionItems(items: RepairCorrectionItem[]): RepairCorrectionItem[] {
  const latest = new Map<string, RepairCorrectionItem>()
  for (const item of items) {
    const old = latest.get(item.imei)
    const time = Date.parse(item.created_at)
    if (!old || time > Date.parse(old.created_at) || (time === Date.parse(old.created_at) && item.id > old.id)) {
      latest.set(item.imei, item)
    }
  }
  return [...latest.values()]
}
