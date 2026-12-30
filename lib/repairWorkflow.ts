export type RepairService = { id: string; name: string; is_active?: boolean | null }

const isReworkService = (service: RepairService) => service.name.trim().toLowerCase() === 'rework'

export function servicesForRepeatRepair<T extends RepairService>(
  selected: T[],
  available: T[],
  choice: 'reassign' | 'rework'
): T[] {
  const normalServices = selected.filter(service => !isReworkService(service))
  if (choice === 'reassign') {
    if (normalServices.length === 0) throw new Error('Select at least one service other than Rework, then scan this phone again.')
    return normalServices
  }

  const reworkServices = available.filter(service => isReworkService(service) && service.is_active !== false)
  if (reworkServices.length !== 1) throw new Error('Exactly one active Rework service is required. Check service settings before continuing.')
  return [...normalServices, reworkServices[0]]
}

export function repairReceiveStatus(serviceNames: string[]): string {
  const combined = serviceNames.join(' ').toLowerCase()
  if (combined.includes('rework')) return 'Reworked'
  if (combined.includes('opening')) return 'Opened'
  if (combined.includes('closing')) return 'Closed'
  if (combined.includes('checking')) return 'Checked'
  return 'Repaired'
}

export function resolveRepairServiceNames(ids: string[], services: RepairService[], requireAll: boolean): string[] {
  const serviceMap = new Map(services.map(service => [service.id, service.name]))
  return ids.map(id => {
    const name = serviceMap.get(id)
    if (!name && requireAll) throw new Error('An assigned service could not be found. Check service settings before receiving.')
    return name || 'Unknown Service'
  })
}

export function repairStatusAsOf(currentStatus: string | null, receivedAt: string | null, endMs: number): string {
  if (!receivedAt || !(new Date(receivedAt).getTime() < endMs)) return 'Pending'
  return currentStatus || 'Unknown'
}
