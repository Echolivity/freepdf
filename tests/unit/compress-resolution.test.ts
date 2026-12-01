import { describe, expect, it } from 'vitest'
import { PDFDocument, PDFName, PDFNumber, PDFRawStream, decodePDFRawStream } from 'pdf-lib'
import { compressPdf } from '../../src/lib/pdf/compress'
import { imagePlacements, scanContent } from '../../src/lib/pdf/placements'
import { fixture, qpdfCheck } from './helpers'
import { nodeCodec } from './node-codec'
import { meanDiff, renderPage } from './render'

/** Images in a file: size in pixels, filter, bytes. */
async function images(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes)
  return doc.context.enumerateIndirectObjects()
    .filter(([, o]) => o instanceof PDFRawStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'))
    .map(([ref, o]) => {
      const d = (o as PDFRawStream).dict
      return { ref: ref.toString(), w: (d.lookup(PDFName.of('Width')) as PDFNumber).asNumber(), h: (d.lookup(PDFName.of('Height')) as PDFNumber).asNumber(), filter: String(d.get(PDFName.of('Filter'))), len: (o as PDFRawStream).contents.length }
    })
}

describe('reading where images are drawn', () => {
  it('scans operators, skipping strings, comments and inline images', () => {
    const ops: string[] = []
    const src = '% comment q\nq 200 0 0 100 50 60 cm (a (nested Q) \\) Q) Tj /Im1 Do Q BI /W 2 /H 2 ID \x00\x01EI\x02 EI\n/Fm#201 Do'
    scanContent(new TextEncoder().encode(src), (op, args) => ops.push(`${op}:${args.join(',')}`))
    expect(ops).toEqual(['q:', 'cm:200,0,0,100,50,60', 'Tj:', 'Do:/Im1', 'Q:', 'Do:/Fm 1'])
  })

  it('finds the drawn size of images on pages and inside nested forms (largest use wins)', async () => {
    const inner = await PDFDocument.create()
    const jpg = await inner.embedJpg(fixture('big.jpg'))
    inner.addPage([400, 400]).drawImage(jpg, { x: 0, y: 0, width: 400, height: 300 })
    const doc = await PDFDocument.create()
    const page = doc.addPage([595, 842])
    // The inner page becomes a form XObject drawn at half size: the image is 200 × 150 pt there.
    const [form] = await doc.embedPdf(await inner.save())
    page.drawPage(form, { x: 0, y: 0, xScale: 0.5, yScale: 0.5 })
    const loaded = await PDFDocument.load(await doc.save())
    const placed = [...imagePlacements(loaded).values()]
    expect(placed).toHaveLength(1)
    expect(placed[0].w).toBeCloseTo(200, 0)
    expect(placed[0].h).toBeCloseTo(150, 0)
  })
})

describe('compression by resolution', () => {
  it('a large photo drawn small is sized to the level’s resolution at its drawn size', async () => {
    const doc = await PDFDocument.create()
    const jpg = await doc.embedJpg(fixture('big.jpg'))
    const before = jpg.width
    // Drawn 2 inches wide: Balanced (150 dpi) → about 300 px wide; Strong (100 dpi) → about 200 px.
    doc.addPage([595, 842]).drawImage(jpg, { x: 50, y: 500, width: 144, height: (144 * jpg.height) / jpg.width })
    const bytes = await doc.save()
    expect(before).toBeGreaterThan(600)
    for (const [level, px] of [['balanced', 300], ['strong', 200]] as const) {
      const r = await compressPdf({ name: 'small.pdf', bytes }, level, nodeCodec)
      const [img] = await images(r.bytes)
      expect(img.w, level).toBeGreaterThanOrEqual(px - 2)
      expect(img.w, level).toBeLessThanOrEqual(px + 2)
      expect(meanDiff(await renderPage(bytes, 1, 0.5), await renderPage(r.bytes, 1, 0.5)), level).toBeLessThan(5)
    }
  }, 60_000)

  it('Light never goes below 300 dpi at the drawn size', async () => {
    const doc = await PDFDocument.create()
    const jpg = await doc.embedJpg(fixture('big.jpg'))
    doc.addPage([595, 842]).drawImage(jpg, { x: 0, y: 0, width: 288, height: (288 * jpg.height) / jpg.width })
    const r = await compressPdf({ name: 'l.pdf', bytes: await doc.save() }, 'light', nodeCodec)
    const [img] = await images(r.bytes)
    // 4 inches at 300 dpi = 1200 px (or the original, if smaller).
    expect(img.w).toBeGreaterThanOrEqual(Math.min(1200, jpg.width) - 2)
  }, 60_000)

  it('the same photo embedded on every page is stored once', async () => {
    const doc = await PDFDocument.create()
    const bytes = fixture('big.jpg')
    for (let i = 0; i < 4; i++) doc.addPage([595, 842]).drawImage(await doc.embedJpg(bytes), { x: 40, y: 300, width: 500, height: 350 })
    const src = await doc.save()
    expect(await images(src)).toHaveLength(4)
    const r = await compressPdf({ name: 'dup.pdf', bytes: src }, 'lossless', null)
    // The three repeated photos, plus anything else repeated per page.
    expect(r.report.duplicatesMerged).toBeGreaterThanOrEqual(3)
    expect(await images(r.bytes)).toHaveLength(1)
    expect(r.bytes.length).toBeLessThan(src.length / 3)
    for (const p of [1, 4]) expect(meanDiff(await renderPage(src, p, 0.3), await renderPage(r.bytes, p, 0.3))).toBe(0)
    qpdfCheck(r.bytes)
  }, 60_000)

  it('JPEG 2000 photos are converted to JPEG, same pixels and colours', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([595, 842])
    const j2k = fixture('compress/photo.j2k')
    const ref = doc.context.register(doc.context.stream(j2k, { Type: 'XObject', Subtype: 'Image', Width: 900, Height: 600, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'JPXDecode' }))
    page.node.setXObject(PDFName.of('Jp'), ref)
    const contents = doc.context.register(doc.context.stream('q 540 0 0 360 27 400 cm /Jp Do Q'))
    page.node.set(PDFName.of('Contents'), contents)
    const bytes = await doc.save()
    const r = await compressPdf({ name: 'jpx.pdf', bytes }, 'light', nodeCodec)
    expect(r.report.recompressed).toBe(1)
    const [img] = await images(r.bytes)
    expect(img.filter).toBe('/DCTDecode')
    expect([img.w, img.h]).toEqual([900, 600])
    expect(img.len).toBeLessThan(j2k.length)
    expect(meanDiff(await renderPage(bytes, 1, 0.5), await renderPage(r.bytes, 1, 0.5))).toBeLessThan(4)
    qpdfCheck(r.bytes)
  }, 60_000)
})

describe('lossless recompression', () => {
  it('weakly deflated streams are recompressed smaller; content is unchanged', async () => {
    const doc = await PDFDocument.create()
    // Varied text (a fixed pseudo-random word sequence): weak deflate leaves room for the strongest.
    const words = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa', 'lambda', 'mu']
    let seed = 7
    const pick = () => words.at((seed = (seed * 16807) % 2147483647) % words.length)!
    const text = Array.from({ length: 3000 }, (_, i) => `BT ${72 + (i % 7)} ${700 - (i % 40)} Td (${pick()} ${pick()}) Tj ET`).join('\n')
    const { deflate } = await import('pako')
    const weak = doc.context.register(PDFRawStream.of(doc.context.obj({ Filter: 'FlateDecode' }), deflate(new TextEncoder().encode(text), { level: 1 })))
    doc.catalog.set(PDFName.of('Extra'), weak)
    const bytes = await doc.save()
    const r = await compressPdf({ name: 'w.pdf', bytes }, 'lossless', null)
    expect(r.report.streamsDeflated).toBeGreaterThan(0)
    const out = await PDFDocument.load(r.bytes)
    const s = out.catalog.lookup(PDFName.of('Extra')) as PDFRawStream
    expect(new TextDecoder().decode(decodePDFRawStream(s).decode())).toBe(text)
  })

  it('PDF/A files keep their metadata stream unfiltered; other files get it compressed', async () => {
    const xmp = (pdfa: boolean) => `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description ${pdfa ? 'xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" pdfaid:part="2" pdfaid:conformance="B"' : ''}>${' '.repeat(4000)}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`
    for (const pdfa of [true, false]) {
      const doc = await PDFDocument.create()
      doc.addPage()
      doc.catalog.set(PDFName.of('Metadata'), doc.context.register(doc.context.stream(xmp(pdfa), { Type: 'Metadata', Subtype: 'XML' })))
      const r = await compressPdf({ name: 'm.pdf', bytes: await doc.save() }, 'balanced', nodeCodec)
      const meta = (await PDFDocument.load(r.unchanged ? await doc.save() : r.bytes)).catalog.lookup(PDFName.of('Metadata')) as PDFRawStream
      expect(meta.dict.get(PDFName.of('Filter')), String(pdfa)).toBe(pdfa ? undefined : PDFName.of('FlateDecode'))
    }
  })
})

