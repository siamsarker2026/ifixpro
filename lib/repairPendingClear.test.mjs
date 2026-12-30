import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deletePreviewedPendingRepairs, groupPendingRepairs, pendingClearCutoff, PENDING_STATUSES } from './repairPendingClear.ts'

test('cutoff includes the selected Dubai date and excludes the next day', () => {
  assert.equal(pendingClearCutoff('2026-12-28'), '2026-12-28T20:00:00.000Z')
  assert.equal(pendingClearCutoff('2024-02-29'), '2024-02-29T20:00:00.000Z')
  assert.throws(() => pendingClearCutoff('2026-02-29'), /valid date/)
})

test('delete batches keep technicians and service snapshots separate', () => {
  const item = (id, technician_id, service_ids) => ({ id, technician_id, service_ids, imei: '', model: null, created_at: '' })
  assert.deepEqual(groupPendingRepairs([
    item('1', 'a', ['glass-free']),
    item('2', 'a', ['glass-free']),
    item('3', 'b', ['glass-free']),
    item('4', 'a', null),
    item('5', 'a', []),
  ]), [
    { technicianId: 'a', serviceIds: ['glass-free'], ids: ['1', '2'] },
    { technicianId: 'b', serviceIds: ['glass-free'], ids: ['3'] },
    { technicianId: 'a', serviceIds: null, ids: ['4'] },
    { technicianId: 'a', serviceIds: [], ids: ['5'] },
  ])
})

function fakeDatabase(rows) {
  return {
    from(table) {
      assert.equal(table, 'repair_request_items')
      const filters = []
      const query = {
        delete() { return this },
        in(column, values) { filters.push(row => values.includes(row[column])); return this },
        eq(column, value) { filters.push(row => row[column] === value); return this },
        is(column, value) { filters.push(row => row[column] === value); return this },
        lt(column, value) { filters.push(row => row[column] < value); return this },
        or(value) {
          assert.equal(value, PENDING_STATUSES)
          filters.push(row => ['assigned', 'pending', 'queued'].includes(row.current_status.toLowerCase()))
          return this
        },
        filter(column, operator, value) {
          assert.equal(operator, 'eq')
          filters.push(row => row[column] !== null && `{${row[column].join(',')}}` === value)
          return this
        },
        async select() {
          const matches = rows.filter(row => filters.every(filter => filter(row)))
          for (const row of matches) rows.splice(rows.indexOf(row), 1)
          return { data: matches.map(({ id }) => ({ id })), error: null }
        },
      }
      return query
    },
  }
}

test('delete rechecks technician, pending status, receive time, date and services', async () => {
  const cutoff = pendingClearCutoff('2026-12-28')
  const item = id => ({ id, technician_id: 'a', service_ids: ['repair'], imei: id, model: null, created_at: '2026-12-27T00:00:00.000Z' })
  const preview = ['valid', 'received', 'completed', 'moved', 'later', 'changed-service'].map(item)
  const rows = preview.map(row => ({ ...row, current_status: 'Assigned', received_at: null }))
  rows.find(row => row.id === 'received').received_at = '2026-12-29T00:00:00.000Z'
  rows.find(row => row.id === 'completed').current_status = 'Repaired'
  rows.find(row => row.id === 'moved').technician_id = 'b'
  rows.find(row => row.id === 'later').created_at = cutoff
  rows.find(row => row.id === 'changed-service').service_ids = ['glass']
  const deleted = new Set()
  await assert.rejects(deletePreviewedPendingRepairs(fakeDatabase(rows), preview, cutoff, deleted), /changed/)
  assert.deepEqual([...deleted], ['valid'])
  assert.deepEqual(rows.map(row => row.id), ['received', 'completed', 'moved', 'later', 'changed-service'])
})

test('delete removes only previewed pending rows for the selected technician', async () => {
  const base = { technician_id: 'a', service_ids: null, model: null, created_at: '2026-12-27T00:00:00.000Z' }
  const preview = [{ ...base, id: 'target', imei: 'target' }]
  const rows = [
    { ...preview[0], current_status: 'Pending', received_at: null },
    { ...base, id: 'not-previewed', imei: 'other', current_status: 'Assigned', received_at: null },
  ]
  const deleted = new Set()
  await deletePreviewedPendingRepairs(fakeDatabase(rows), preview, pendingClearCutoff('2026-12-28'), deleted)
  assert.deepEqual([...deleted], ['target'])
  assert.deepEqual(rows.map(row => row.id), ['not-previewed'])
})
