import assert from 'node:assert/strict'
import { test } from 'node:test'
import { glassCountsWithManual, isManualGlassStatus, parseGlassManualQuantity, validGlassWorkDate } from './glassEfficiency.ts'

test('manual quantities add to scanned counts without changing Closed', () => {
  assert.deepEqual(
    glassCountsWithManual({ Closed: 4, Open: 3, 'Clay Done': 2, 'Water Tape Remove Done': 1 }, { Open: 5, 'Clay Done': 7, 'Water Tape Remove Done': 8 }),
    { Closed: 4, Open: 8, 'Clay Done': 9, 'Water Tape Remove Done': 9 }
  )
  assert.deepEqual(glassCountsWithManual({}, {}), { Closed: 0, Open: 0, 'Clay Done': 0, 'Water Tape Remove Done': 0 })
  assert.equal(isManualGlassStatus('Closed'), false)
})

test('manual input accepts only whole non-negative database-sized quantities', () => {
  assert.equal(parseGlassManualQuantity(''), 0)
  assert.equal(parseGlassManualQuantity(' 23 '), 23)
  for (const value of ['-1', '1.5', '2e3', 'abc', '2147483648']) {
    assert.equal(parseGlassManualQuantity(value), null)
  }
})

test('work dates must be real ISO calendar dates', () => {
  assert.equal(validGlassWorkDate('2026-12-30'), true)
  assert.equal(validGlassWorkDate('2026-02-30'), false)
  assert.equal(validGlassWorkDate('2026-2-1'), false)
  assert.equal(validGlassWorkDate('0000-01-01'), false)
})
