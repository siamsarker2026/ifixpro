type RepairDevice = {
  model: string | null
  gb: string | null
  color: string | null
}

type LookupResponse = {
  success?: boolean
  device?: RepairDevice
  error?: string
}

export function repairDeviceFromLookup(status: number, result: LookupResponse): RepairDevice | null {
  if (status === 404 && result.error === 'IMEI not found') return null
  if (status < 200 || status >= 300 || !result.success || !result.device) {
    throw new Error(result.error || 'Could not load Master Data.')
  }
  return result.device
}
