import assert from 'node:assert/strict'
import { test } from 'node:test'
import { correctionImeis, correctionStart, latestCorrectionItems } from './repairCorrections.ts'

test('start date is inclusive Dubai midnight and rejects invalid dates', () => {
  assert.equal(correctionStart('2026-12-31'), '2026-12-30T20:00:00.000Z')
  assert.throws(() => correctionStart('2026-02-30'), /valid start date/)
  assert.throws(() => correctionStart('31/12/2026'), /valid start date/)
})

test('bulk input preserves leading zeros, deduplicates, and rejects malformed or oversized batches', () => {
  assert.deepEqual(correctionImeis('035108047098306\n356597925681194,035108047098306;102'), ['035108047098306', '356597925681194', '102'])
  assert.throws(() => correctionImeis(''), /between 1 and 500/)
  assert.throws(() => correctionImeis('351080470983062 BAD'), /15-digit/)
  assert.throws(() => correctionImeis(Array.from({ length: 501 }, (_, i) => String(i).padStart(15, '0')).join('\n')), /between 1 and 500/)
})

test('only the latest record per IMEI is selected without altering received statuses or services', () => {
  const row = (id, imei, created_at, current_status, received_at = null) => ({
    id, imei, created_at, current_status, received_at,
    technician_id: 'source', model: 'Phone', service_ids: ['battery'],
  })
  const oldest = row('a', 'one', '2026-12-31T01:00:00Z', 'Assigned')
  const received = row('b', 'one', '2027-01-01T01:00:00Z', 'Repaired', '2027-01-01T03:00:00Z')
  const tied = row('c', 'one', '2027-01-01T05:00:00+04:00', 'Reworked', '2027-01-01T03:00:00Z')
  const second = row('d', 'two', '2026-12-31T01:00:00Z', 'Assigned')
  const input = [received, second, oldest, tied]
  const snapshot = structuredClone(input)
  assert.deepEqual(latestCorrectionItems(input), [tied, second])
  assert.deepEqual(input, snapshot)
})
