import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import JSZip from 'jszip'
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument } from 'pdf-lib'
import { createCanvas } from '@napi-rs/canvas'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import './render'
import { pdfToDocx } from '../../src/lib/convert/pdfToOffice'
import { pdfFontFamily } from '../../src/lib/convert/drawnTables'
import { buildDocx } from '../../src/lib/convert/ooxml'

const plexPath = join(process.cwd(), 'node_modules/@expo-google-fonts/ibm-plex-sans-arabic/400Regular/IBMPlexSansArabic_400Regular.ttf')

async function open(bytes: Uint8Array) {
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), fontExtraProperties: true, verbosity: 0 } as never)
  return { doc: await task.promise, close: () => task.destroy() }
}

async function textOf(bytes: Uint8Array): Promise<string> {
  const { doc, close } = await open(bytes)
  const c = await (await doc.getPage(1)).getTextContent()
  await close()
  return c.items.map((it) => ('str' in it ? it.str : '')).join(' ')
}

/** The synthetic Arabic form from scripts/make-table-form-fixture.mjs. */
const formPdf = async () => new Uint8Array(readFileSync(join(process.cwd(), 'tests/fixtures/office/arabic-form.pdf')))

describe('Arabic ligatures (PDF.js patched by scripts/patch-pdfjs.mjs)', () => {
  it('lam-alef and other ligature glyphs read back in logical order', async () => {
    const doc = await PDFDocument.create()
    doc.registerFontkit(fontkit)
    const plex = await doc.embedFont(readFileSync(plexPath))
    const page = doc.addPage([400, 200])
    const words = 'الاسم لا الإدارة المجال'
    page.drawText(words, { x: 20, y: 100, size: 18, font: plex })
    const text = await textOf(await doc.save())
    for (const w of words.split(' ')) expect(text).toContain(w)
  })

  it('the patch is in place in both PDF.js builds', () => {
    for (const f of ['build/pdf.worker.min.mjs', 'legacy/build/pdf.worker.mjs']) {
      expect(readFileSync(join(process.cwd(), 'node_modules/pdfjs-dist', f), 'utf8')).toContain('/*fp-rtl-ligature*/')
    }
  })
})

describe('tables rebuilt from drawn cells', () => {
  it('font names become families and weights', () => {
    expect(pdfFontFamily('AAAAAB+SakkalMajalla-Bold')).toEqual({ family: 'Sakkal Majalla', bold: true })
    expect(pdfFontFamily('AAAAAF+ArialMT')).toEqual({ family: 'Arial', bold: false })
    expect(pdfFontFamily('TimesNewRomanPS-BoldMT')).toEqual({ family: 'Times New Roman', bold: true })
    expect(pdfFontFamily('Calibri,Bold')).toEqual({ family: 'Calibri', bold: true })
    expect(pdfFontFamily('AAAAAC+IBMPlexSansArabic')).toEqual({ family: 'IBM Plex Sans Arabic', bold: false })
    expect(pdfFontFamily('g_d0_f1')).toBeNull()
  })

  it('a coloured-cell Arabic form becomes one right-to-left Word table with merges and shading', async () => {
    const { doc, close } = await open(await formPdf())
    const png = new Uint8Array(createCanvas(4, 4).toBuffer('image/png'))
    const r = await pdfToDocx(doc as never, [1], { pageBreaks: false, images: false, tables: true, title: 'form', OPS: pdfjs.OPS as never, crop: async () => ({ bytes: png, ext: 'png' }) })
    await close()
    expect(r.tables).toBe(1)
    const xml = await (await JSZip.loadAsync(r.bytes)).file('word/document.xml')!.async('string')
    const tables = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g) ?? []
    expect(tables).toHaveLength(1)
    const tbl = tables[0]
    expect(tbl).toContain('<w:bidiVisual/>')
    // Three grid columns (label | value | value), five rows.
    expect(tbl.match(/<w:gridCol /g)).toHaveLength(3)
    expect(tbl.match(/<w:tr>/g)).toHaveLength(5)
    // Label cells keep their green, values their light green.
    const fills = [...new Set([...tbl.matchAll(/w:fill="([0-9A-F]{6})"/g)].map((m) => m[1]))]
    expect(fills).toHaveLength(2)
    const near = (hex: string, r: number, g: number, b: number) => [0, 2, 4].every((i, k) => Math.abs(parseInt(hex.slice(i, i + 2), 16) - [r, g, b][k]) <= 2)
    expect(fills.some((f) => near(f, 15, 168, 102))).toBe(true)
    expect(fills.some((f) => near(f, 217, 235, 224))).toBe(true)
    // Single values span the two value columns; the tall label is merged over two rows.
    expect(tbl).toContain('<w:gridSpan w:val="2"/>')
    expect(tbl).toContain('<w:vMerge w:val="restart"/>')
    expect(tbl).toContain('<w:vMerge/>')
    const cellTexts = [...tbl.matchAll(/<w:t xml:space="preserve">([^<]*)<\/w:t>/g)].map((m) => m[1])
    for (const t of ['اسم البرنامج', 'مهارات الرياضات', 'المجال', 'الرياضة والصحة', 'بداية التنفيذ', 'اليوم الرابع', 'الأسبوع العاشر', 'المعلم المنفذ', 'جميع طلاب المدرسة', 'الاسم الثاني']) expect(cellTexts).toContain(t)
    // In a right-to-left table the label (rightmost on the page) is the first cell of its row.
    const firstRow = tbl.match(/<w:tr>[\s\S]*?<\/w:tr>/)![0]
    expect(firstRow.indexOf('اسم البرنامج')).toBeLessThan(firstRow.indexOf('مهارات الرياضات'))
    // The PDF's font is carried over.
    expect(tbl).toContain('w:cs="IBM Plex Sans Arabic"')
    // Table text isn't repeated as running paragraphs; text outside the table still is.
    const outside = xml.replace(/<w:tbl>[\s\S]*?<\/w:tbl>/g, '')
    expect(outside).not.toContain('المجال')
    expect(outside).toContain('Footer note')
    expect(outside).toContain('بطاقة تنفيذ برنامج')
  })
})

describe('pictures in rows', () => {
  it('a row of pictures is one centred line, scaled together to fit the text width', async () => {
    const png = new Uint8Array(createCanvas(4, 4).toBuffer('image/png'))
    const im = { bytes: png, ext: 'png' as const, width: 200, height: 150 }
    const bytes = await buildDocx([{ type: 'imageRow', images: [im, im, im], gap: 20 }], { title: 't', pageWidth: 595, pageHeight: 842, margins: { top: 54, bottom: 54, left: 54, right: 54 }, bodySize: 11 })
    const zip = await JSZip.loadAsync(bytes)
    const xml = await zip.file('word/document.xml')!.async('string')
    const paras = xml.match(/<w:p>[\s\S]*?<\/w:p>/g)!.filter((p) => p.includes('<w:drawing>'))
    expect(paras).toHaveLength(1)
    expect(paras[0].match(/<w:drawing>/g)).toHaveLength(3)
    // 600 pt of pictures is wider than the 487 pt text width: together with the spacers they fit inside it.
    const widths = [...paras[0].matchAll(/<wp:extent cx="(\d+)"/g)].map((m) => Number(m[1]) / 12700)
    expect(widths).toHaveLength(3)
    expect(widths.reduce((a, b) => a + b, 0) + 2 * 3 * 3.5).toBeLessThan(487)
    expect(widths.reduce((a, b) => a + b, 0)).toBeGreaterThan(487 * 0.85)
    expect(Object.keys(zip.files).filter((f) => f.startsWith('word/media/') && !f.endsWith('/'))).toHaveLength(3)
  })
})
