import { jsPDF } from 'jspdf'
import { autoTable, type CellHookData } from 'jspdf-autotable'

type EfficiencyPdfOptions = {
  title: string
  date: string
  headers: string[]
  rows: (string | number)[][]
  summaryStart?: number
}

export function createEfficiencyPdf({ title, date, headers, rows, summaryStart }: EfficiencyPdfOptions): jsPDF {
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' })
  const pageWidth = doc.internal.pageSize.getWidth() - 20
  const firstWidth = pageWidth * 0.22
  const lastWidth = pageWidth * 0.08
  const middleWidth = (pageWidth - firstWidth - lastWidth) / Math.max(headers.length - 2, 1)
  const columnStyles: Record<number, { cellWidth: number; halign: 'left' | 'center' }> = {}
  headers.forEach((_, index) => {
    columnStyles[index] = {
      cellWidth: index === 0 ? firstWidth : index === headers.length - 1 ? lastWidth : middleWidth,
      halign: index === 0 ? 'left' : 'center',
    }
  })

  doc.setFontSize(14)
  doc.text(title, 10, 11)
  doc.setFontSize(9)
  doc.text(`Date: ${date} (Dubai time)`, 10, 17)
  autoTable(doc, {
    startY: 21,
    head: [headers],
    body: rows,
    styles: { fontSize: 8, cellPadding: 1.2, overflow: 'linebreak', valign: 'middle' },
    headStyles: { fillColor: [15, 23, 42], halign: 'center', valign: 'middle' },
    columnStyles,
    tableWidth: pageWidth,
    rowPageBreak: 'avoid',
    didParseCell: (cell: CellHookData) => {
      if (cell.section === 'body' && summaryStart !== undefined && cell.row.index >= summaryStart) {
        cell.cell.styles.fillColor = [241, 245, 249]
        if (cell.row.index <= summaryStart + 1) cell.cell.styles.fontStyle = 'bold'
      }
    },
    margin: { left: 10, right: 10, bottom: 10, top: 10 },
  })
  return doc
}
