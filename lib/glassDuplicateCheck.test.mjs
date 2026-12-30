import assert from 'node:assert/strict'
import { test } from 'node:test'
import { glassScanDecision } from './glassDuplicateCheck.ts'

test('pending records always block, even alongside a completed duplicate', () => {
  assert.equal(glassScanDecision([
    { current_status: 'Closed', service_ids: ['glass-service'] },
    { current_status: ' pending ', service_ids: [] },
  ], 'Closed', 'glass-service'), 'pending')
})

test('a pending record beyond the first 50 entries still blocks', () => {
  const rows = Array.from({ length: 60 }, () => ({ current_status: 'Repaired', service_ids: [] }))
  rows.push({ current_status: 'Assigned', service_ids: [] })
  assert.equal(glassScanDecision(rows, 'Closed', 'glass-service'), 'pending')
})

test('matching completed glass records require confirmation', () => {
  assert.equal(glassScanDecision([{ current_status: 'Closed', service_ids: ['glass-service'] }], 'Closed', 'glass-service'), 'duplicate')
})

test('previously repaired phones and other completed services do not block glass scans', () => {
  assert.equal(glassScanDecision([{ current_status: 'Repaired', service_ids: [] }], 'Closed', 'glass-service'), 'clear')
  assert.equal(glassScanDecision([{ current_status: 'Open', service_ids: ['glass-service'] }], 'Closed', 'glass-service'), 'clear')
  assert.equal(glassScanDecision([{ current_status: 'Closed', service_ids: ['other-service'] }], 'Closed', 'glass-service'), 'clear')
})
