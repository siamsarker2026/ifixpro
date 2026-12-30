import assert from 'node:assert/strict'
import { test } from 'node:test'
import { repairReceiveStatus, repairStatusAsOf, resolveRepairServiceNames, servicesForRepeatRepair } from './repairWorkflow.ts'

const repair = { id: 'repair', name: 'Battery' }
const rework = { id: 'rework', name: 'Rework', is_active: true }

test('repeat repair choice preserves selected services and adds Rework only when requested', () => {
  assert.deepEqual(servicesForRepeatRepair([repair], [rework], 'reassign'), [repair])
  assert.deepEqual(servicesForRepeatRepair([repair], [rework], 'rework'), [repair, rework])
  assert.deepEqual(servicesForRepeatRepair([repair, rework], [rework], 'rework'), [repair, rework])
  assert.deepEqual(servicesForRepeatRepair([repair, rework], [rework], 'reassign'), [repair])
})

test('repeat repair refuses an unavailable Rework service or an empty reassignment', () => {
  assert.throws(() => servicesForRepeatRepair([repair], [], 'rework'), /active Rework service/)
  assert.throws(() => servicesForRepeatRepair([repair], [rework, rework], 'rework'), /active Rework service/)
  assert.throws(() => servicesForRepeatRepair([rework], [rework], 'reassign'), /other than Rework/)
})

test('Rework takes priority over other services when receiving', () => {
  assert.equal(repairReceiveStatus(['Opening', 'Rework']), 'Reworked')
  assert.equal(repairReceiveStatus(['Closing', 'Rework']), 'Reworked')
  assert.equal(repairReceiveStatus(['Opening']), 'Opened')
  assert.equal(repairReceiveStatus(['Closing']), 'Closed')
  assert.equal(repairReceiveStatus(['Battery']), 'Repaired')
})

test('receiving does not guess the status when an assigned service cannot be resolved', () => {
  assert.deepEqual(resolveRepairServiceNames(['repair', 'rework'], [rework, repair], true), ['Battery', 'Rework'])
  assert.throws(() => resolveRepairServiceNames(['rework'], [], true), /could not be found/)
  assert.deepEqual(resolveRepairServiceNames(['rework'], [], false), ['Unknown Service'])
})

test('report status preserves actual received status as of the selected day', () => {
  const end = Date.parse('2026-12-29T20:00:00Z')
  for (const status of ['Opened', 'Closed', 'Reworked', 'Repaired']) {
    assert.equal(repairStatusAsOf(status, '2026-12-29T19:00:00Z', end), status)
  }
  assert.equal(repairStatusAsOf('Reworked', '2026-12-29T20:00:00Z', end), 'Pending')
  assert.equal(repairStatusAsOf('Repaired', null, end), 'Pending')
  assert.equal(repairStatusAsOf(null, '2026-12-29T19:00:00Z', end), 'Unknown')
})
