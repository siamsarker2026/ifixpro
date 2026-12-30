import assert from 'node:assert/strict'
import { test } from 'node:test'
import { repairDeviceFromLookup } from './repairDeviceLookup.ts'

test('a genuinely missing IMEI allows manual model entry', () => {
  assert.equal(repairDeviceFromLookup(404, { success: false, error: 'IMEI not found' }), null)
})

test('invalid IMEIs and database errors remain errors', () => {
  assert.throws(() => repairDeviceFromLookup(400, { error: 'Invalid IMEI format' }), /Invalid IMEI format/)
  assert.throws(() => repairDeviceFromLookup(404, { error: 'Database error: unavailable' }), /Database error/)
  assert.throws(() => repairDeviceFromLookup(500, { error: 'Server/database error' }), /Server\/database error/)
})

test('existing Master Data is returned unchanged', () => {
  const device = { model: 'Phone', gb: '128GB', color: 'Black' }
  assert.deepEqual(repairDeviceFromLookup(200, { success: true, device }), device)
})
