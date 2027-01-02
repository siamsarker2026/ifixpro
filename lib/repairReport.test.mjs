import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fetchReportPages, isStockVerificationCurrent, openingCountsByTechnician, reportGiven, reportOpening } from './repairReport.ts'

test('opening counts include phones with technicians at the start of the selected Dubai day', () => {
  const start = Date.parse('2026-12-29T20:00:00Z')
  const items = [
    { technician_id: 'erfan', created_at: '2026-12-28T15:00:00Z', received_at: null },
    { technician_id: 'erfan', created_at: '2026-12-28T15:00:00Z', received_at: '2026-12-29T20:00:00Z' },
    { technician_id: 'erfan', created_at: '2026-12-28T15:00:00Z', received_at: '2026-12-29T19:59:59Z' },
    { technician_id: 'erfan', created_at: '2026-12-29T20:00:00Z', received_at: null },
    { technician_id: 'other', created_at: '2026-12-28T15:00:00Z', received_at: null },
    { technician_id: null, created_at: '2026-12-28T15:00:00Z', received_at: null }
  ]
  const counts = openingCountsByTechnician(items, start)
  assert.equal(counts.get('erfan'), 2)
  assert.equal(counts.get('other'), 1)
})

test('open-day openings follow actual carryover while locked openings use saved balances', () => {
  assert.equal(reportOpening(false, 11, 13), 13)
  assert.equal(reportOpening(true, 11, 13), 11)
  assert.equal(reportOpening(false, null, 0), 0)
})

test('open-day given counts follow live assignments while locked days use saved snapshots', () => {
  assert.equal(reportGiven(false, 15, 13), 13)
  assert.equal(reportGiven(true, 15, 13), 15)
  assert.equal(reportGiven(false, null, 0), 0)
})

test('changed open-day counts require verification again without changing locked verification', () => {
  const stock = { physical_verified: true, locked_at: null, opening_pending: 11, newly_given: 17, closing_pending: 15 }
  assert.equal(isStockVerificationCurrent(stock, 13, 17, 17), false)
  assert.equal(isStockVerificationCurrent({ ...stock, opening_pending: 13, closing_pending: 17 }, 13, 17, 17), true)
  assert.equal(isStockVerificationCurrent({ ...stock, locked_at: '2026-12-30T20:00:00Z' }, 13, 17, 17), true)
})

test('report pagination includes all rows and does not return partial data on error', async () => {
  const rows = Array.from({ length: 1002 }, (_, index) => index)
  const pages = await fetchReportPages(async (from, to) => ({ data: rows.slice(from, to + 1), error: null }))
  assert.deepEqual(pages.data, rows)

  const failed = await fetchReportPages(async from => from === 0
    ? { data: rows.slice(0, 1000), error: null }
    : { data: null, error: 'failed' })
  assert.deepEqual(failed, { data: [], error: 'failed' })

  const missing = await fetchReportPages(async () => ({ data: null, error: null }))
  assert.match(missing.error.message, /no page data/)
})
