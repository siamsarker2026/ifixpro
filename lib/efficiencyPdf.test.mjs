import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEfficiencyPdf } from './efficiencyPdf.ts'

test('landscape repair report keeps all technician columns together on one page', () => {
  const names = Array.from({ length: 15 }, (_, i) => `Tech ${i + 1}`)
  const pdf = createEfficiencyPdf({
    title: 'Daily Work Efficiency - Repair',
    date: '2027-01-02',
    headers: ['Job work', ...names, 'Grand Total'],
    rows: [
      ['Battery', ...names.map(() => 1), 15],
      ['Other work', ...names.map(() => 42), ''],
    ],
    summaryStart: 1,
  })
  assert.equal(pdf.internal.getNumberOfPages(), 1)
  assert.ok(pdf.internal.pageSize.getWidth() > pdf.internal.pageSize.getHeight())
  const output = pdf.output()
  for (const name of names) assert.ok(output.includes(name), `Missing ${name}`)
  assert.ok(output.includes('Grand Total'))
  assert.ok(output.includes('42'))
  for (const column of pdf.lastAutoTable.columns) {
    const cell = pdf.lastAutoTable.head[0].cells[column.index]
    assert.ok(cell.x + cell.width <= pdf.internal.pageSize.getWidth() - 10 + 0.01)
  }
})

test('long glass reports continue vertically without losing rows', () => {
  const rows = Array.from({ length: 100 }, (_, i) => [`Technician ${i + 1}`, 1, 3, 3, 0, 7])
  const pdf = createEfficiencyPdf({
    title: 'Daily Work Efficiency - Glass',
    date: '2027-01-02',
    headers: ['Technician', 'Closed', 'Open', 'Clay Done', 'Water Tape Remove Done', 'Total'],
    rows,
  })
  assert.ok(pdf.internal.getNumberOfPages() > 1)
  const output = pdf.output()
  assert.ok(output.includes('Technician 1'))
  assert.ok(output.includes('Technician 100'))
  assert.ok(output.includes('Technician 50'))
})

test('a typical daily repair summary fits on one landscape page', () => {
  const headers = ['Job work', ...Array.from({ length: 7 }, (_, i) => `Technician ${i + 1}`), 'Grand Total']
  const rows = Array.from({ length: 18 }, (_, i) => [`Repair service ${i + 1}`, 1, 2, '', '', 1, 0, 0, 4])
  rows.push(...['Grand Total of repaired qty', 'Pending', 'Rejected', 'Other work', 'Auto efficiency', 'Efficiency']
    .map(label => [label, '', '', '', '', '', '', '', '']))
  const pdf = createEfficiencyPdf({ title: 'Daily Work Efficiency - Repair', date: '2027-01-02', headers, rows, summaryStart: 18 })
  assert.equal(pdf.internal.getNumberOfPages(), 1)
  assert.ok(pdf.output().includes('Efficiency'))
})
