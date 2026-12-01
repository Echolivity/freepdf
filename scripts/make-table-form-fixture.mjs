// Synthetic Arabic form for PDF → Word table tests. Re-run: node scripts/make-table-form-fixture.mjs
// Coloured label cells on the right, value cells on the left, white gaps between cells (the way
// Word/iOS forms are drawn), one label merged over two rows and one value split into two cells.
// All text is invented.
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import fontkit from '@pdf-lib/fontkit'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const plexPath = join(root, 'node_modules/@expo-google-fonts/ibm-plex-sans-arabic/400Regular/IBMPlexSansArabic_400Regular.ttf')

async function formPdf() {
  const doc = await PDFDocument.create()
  doc.registerFontkit(fontkit)
  const plex = await doc.embedFont(readFileSync(plexPath))
  const helv = await doc.embedFont(StandardFonts.Helvetica)
  const page = doc.addPage([595, 842])
  const green = rgb(0.06, 0.66, 0.4)
  const light = rgb(0.85, 0.92, 0.88)
  const ar = (p, t, right, y, f = plex, size = 13) => p.drawText(t, { x: right - f.widthOfTextAtSize(t, size), y, size, font: f })
  ar(page, 'بطاقة تنفيذ برنامج', 400, 760, plex, 16)
  // Rows, top to bottom: [label, value] or [label, value-left, value-right]; 3 pt white gaps.
  const L = { x: 400, w: 150 }, V = { x: 50, w: 347 }
  const rowH = 30
  const rows = [
    { y: 700, label: 'اسم البرنامج', values: ['مهارات الرياضات'] },
    { y: 667, label: 'المجال', values: ['الرياضة والصحة'] },
    { y: 634, label: 'بداية التنفيذ', values: ['الأسبوع العاشر', 'اليوم الرابع'] },
    { y: 601, label: 'المعلم المنفذ', values: ['جميع طلاب المدرسة'] },
    // The label above spans this row too (one tall green cell); the value is its own cell.
    { y: 568, values: ['الاسم الثاني'] },
  ]
  for (const r of rows) {
    if (r.label) {
      const tall = r.label === 'المعلم المنفذ'
      page.drawRectangle({ x: L.x, y: tall ? r.y - rowH - 3 : r.y, width: L.w, height: tall ? 2 * rowH + 3 : rowH, color: green })
      ar(page, r.label, L.x + L.w - 8, (tall ? r.y - 18 : r.y) + 10)
    }
    if (r.values.length === 1) {
      page.drawRectangle({ x: V.x, y: r.y, width: V.w, height: rowH, color: light })
      ar(page, r.values[0], V.x + V.w - 8, r.y + 10)
    } else {
      const half = (V.w - 3) / 2
      page.drawRectangle({ x: V.x, y: r.y, width: half, height: rowH, color: light })
      page.drawRectangle({ x: V.x + half + 3, y: r.y, width: half, height: rowH, color: light })
      ar(page, r.values[0], V.x + half - 8, r.y + 10)
      ar(page, r.values[1], V.x + V.w - 8, r.y + 10)
    }
  }
  page.drawText('Footer note', { x: 50, y: 500, size: 11, font: helv })
  return doc.save()
}

writeFileSync(join(root, 'tests/fixtures/office/arabic-form.pdf'), await formPdf())
console.log('wrote tests/fixtures/office/arabic-form.pdf')
