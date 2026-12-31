import assert from 'node:assert/strict'
import { test } from 'node:test'
import { otherWorkByTechnician, saveRepairOtherWork } from './repairOtherWork.ts'

function fakeDatabase(responses) {
  const calls = []
  return {
    calls,
    from(table) {
      const call = { table, filters: [] }
      calls.push(call)
      const query = {
        select(columns) { call.select = columns; return query },
        eq(column, value) { call.filters.push([column, value]); return query },
        in(column, value) { call.filters.push([column, value]); return query },
        is(column, value) { call.filters.push([column, value]); return query },
        update(value) { call.update = value; return query },
        insert(value) { call.insert = value; return query },
        async maybeSingle() { return responses.shift() },
        async single() { return responses.shift() }
      }
      return query
    }
  }
}

const ok = data => ({ data, error: null })
const technician = ok({ id: 'tech' })

test('other work is available for each technician even without phone stock', () => {
  assert.deepEqual(otherWorkByTechnician([
    { technician_id: 'with-stock', other_work: ' Battery work ' },
    { technician_id: 'without-stock', other_work: ' 20 pcs glue remove ' },
    { technician_id: 'empty', other_work: ' ' }
  ]), { 'with-stock': 'Battery work', 'without-stock': '20 pcs glue remove' })
  assert.throws(() => otherWorkByTechnician(null), /Invalid other work response/)
  assert.throws(() => otherWorkByTechnician([{ technician_id: 'tech', other_work: null }]), /Invalid other work record/)
})

test('saves remarks to an existing unlocked stock record without modifying counts', async () => {
  const record = { id: 'stock', other_work: 'Glue removal', newly_given: 12 }
  const db = fakeDatabase([technician, ok({ id: 'stock' }), ok(record)])
  assert.deepEqual(await saveRepairOtherWork(db, 'tech', '2026-12-31', '  Glue removal  '), { record })
  assert.deepEqual(db.calls[2].update, { other_work: 'Glue removal' })
  assert.deepEqual(db.calls[2].filters, [
    ['id', 'stock'], ['technician_id', 'tech'], ['stock_date', '2026-12-31'], ['locked_at', null]
  ])
})

test('creates a remarks record for a technician with no stock', async () => {
  const record = { id: 'new', other_work: 'Other work' }
  const db = fakeDatabase([technician, ok(null), ok(record)])
  assert.deepEqual(await saveRepairOtherWork(db, 'tech', '2026-12-31', 'Other work'), { record })
  assert.deepEqual(db.calls[2].insert, { technician_id: 'tech', stock_date: '2026-12-31', other_work: 'Other work' })
})

test('clearing remarks stores null, and failed or locked writes are reported', async () => {
  const db = fakeDatabase([technician, ok({ id: 'stock' }), ok(null)])
  assert.equal((await saveRepairOtherWork(db, 'tech', '2026-12-31', ' ')).status, 409)
  assert.deepEqual(db.calls[2].update, { other_work: null })

  const failed = fakeDatabase([technician, ok(null), { data: null, error: { message: 'write denied' } }])
  assert.deepEqual(await saveRepairOtherWork(failed, 'tech', '2026-12-31', 'test'), { error: 'write denied', status: 500 })

  const missing = fakeDatabase([ok(null)])
  assert.deepEqual(await saveRepairOtherWork(missing, 'tech', '2026-12-31', 'test'), { error: 'Technician not found', status: 404 })
  assert.equal(missing.calls.length, 1)
})
