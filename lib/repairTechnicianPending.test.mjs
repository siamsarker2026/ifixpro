import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fetchTechnicianPending } from './repairTechnicianPending.ts'
import { PENDING_STATUSES } from './repairPendingClear.ts'

function fakeDatabase(rows, failPage = -1) {
  let pageNumber = 0
  const calls = []
  return {
    calls,
    from(table) {
      assert.equal(table, 'repair_request_items')
      const filters = {}
      const query = {
        select() { calls.push('select'); return query },
        eq(key, value) { filters[key] = value; return query },
        is(key, value) { filters[key] = value; return query },
        or(value) { filters.statuses = value; return query },
        order() { return query },
        limit(value) { filters.limit = value; return query },
        gt(key, value) { filters.after = value; return query },
        then(resolve, reject) {
          if (pageNumber++ === failPage) return Promise.resolve({ data: null, error: { message: 'read failed' } }).then(resolve, reject)
          const validStatuses = new Set(filters.statuses.split(',').map(part => part.split('.').at(-1).toLowerCase()))
          const data = rows.filter(row => row.technician_id === filters.technician_id &&
            row.received_at === filters.received_at && validStatuses.has(row.current_status.toLowerCase()) &&
            (!filters.after || row.id > filters.after)).sort((a, b) => a.id.localeCompare(b.id)).slice(0, filters.limit)
          return Promise.resolve({ data, error: null }).then(resolve, reject)
        }
      }
      return query
    }
  }
}

const row = (id, technician_id, current_status, received_at = null) => ({
  id, technician_id, current_status, received_at, imei: id, model: 'Phone',
  service_ids: [], created_at: `2026-12-${id === 'a' ? '01' : '02'}T00:00:00Z`
})

test('only returns unreceived pending records for the selected technician', async () => {
  const db = fakeDatabase([
    row('a', 'one', 'Assigned'), row('b', 'one', 'Pending'), row('c', 'one', 'queued'),
    row('d', 'one', 'Repaired'), row('e', 'one', 'Assigned', '2026-12-03T00:00:00Z'),
    row('f', 'two', 'Assigned')
  ])
  const items = await fetchTechnicianPending(db, 'one', PENDING_STATUSES)
  assert.deepEqual(items.map(item => item.id), ['c', 'b', 'a'])
  assert.deepEqual(db.calls, ['select'])
})

test('reads all pending pages and reports errors without returning partial results', async () => {
  const rows = Array.from({ length: 501 }, (_, i) => row(String(i).padStart(3, '0'), 'one', 'Assigned'))
  const db = fakeDatabase(rows)
  assert.equal((await fetchTechnicianPending(db, 'one', PENDING_STATUSES)).length, 501)
  assert.deepEqual(db.calls, ['select', 'select'])
  await assert.rejects(fetchTechnicianPending(fakeDatabase(rows, 1), 'one', PENDING_STATUSES), /read failed/)
})
