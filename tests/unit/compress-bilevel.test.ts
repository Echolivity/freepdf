/**
 * Black-and-white (1-bit) images: the CCITT Group 4 encoder, the resampler and how Compress PDF uses
 * them. Decoding is done by PDF.js (the same decoder the app and most viewers use), rendering each
 * image at one pixel per sample so that "identical" means every pixel.
 */
import { describe, expect, it } from 'vitest'
import { deflate } from 'pako'
import { PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, decodePDFRawStream, type PDFContext } from 'pdf-lib'
import { downsampleBilevel, encodeG4 } from '../../src/lib/pdf/ccitt'
import { compressPdf, type CompressionLevel } from '../../src/lib/pdf/compress'
import { fixture, qpdfCheck } from './helpers'
import { nodeCodec } from './node-codec'
import { meanDiff, pageTexts, renderPage } from './render'

const N = (s: string) => PDFName.of(s)

/** Packed 1-bit rows (MSB first, rows padded to a byte) from a pixel function: true = sample bit 1. */
function bits(w: number, h: number, f: (x: number, y: number) => boolean): Uint8Array {
  const rb = (w + 7) >> 3
  const d = new Uint8Array(rb * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (f(x, y)) d[y * rb + (x >> 3)] |= 0x80 >> (x & 7)
  return d
}
const bit = (d: Uint8Array, w: number, x: number, y: number) => (d[y * ((w + 7) >> 3) + (x >> 3)] >> (7 - (x & 7))) & 1

function rng(seed: number) {
  let s = seed
  return () => (s = (s * 16807) % 2147483647) / 2147483647
}

/** Scanner speckle: about 4% of pixels flipped, so test images are as large as real scans. */
function speckled(f: (x: number, y: number) => boolean, seed = 99): (x: number, y: number) => boolean {
  const r = rng(seed)
  return (x, y) => (r() < 0.04 ? !f(x, y) : f(x, y))
}

/** The scan fixture's pixels (2480 × 3508, typed text with speckle), cropped: realistic scanner output. */
async function scanBits(w: number, h: number): Promise<Uint8Array> {
  const doc = await PDFDocument.load(fixture('compress/scan-bw.pdf'))
  const [, s] = doc.context.enumerateIndirectObjects().find(([, o]) => o instanceof PDFRawStream && o.dict.get(N('Subtype')) === N('Image'))!
  const full = decodePDFRawStream(s as PDFRawStream).decode()
  const srcRb = 2480 / 8
  // Start a little way down the page, where the text begins.
  return bits(w, h, (x, y) => ((full[(y + 200) * srcRb + (x >> 3)] >> (7 - (x & 7))) & 1) === 1)
}

/** One page exactly the image's size in points, drawing it at one sample per point. */
async function imagePdf(w: number, h: number, stream: (ctx: PDFContext) => PDFRawStream, pageSize: [number, number] = [w, h]) {
  const doc = await PDFDocument.create()
  const page = doc.addPage(pageSize)
  const ref = doc.context.register(stream(doc.context))
  page.node.setXObject(N('Im'), ref)
  page.node.set(N('Contents'), doc.context.register(doc.context.stream(`q 0 0 1 rg ${pageSize[0]} 0 0 ${pageSize[1]} 0 0 cm /Im Do Q`)))
  return doc.save()
}
const flateImage = (data: Uint8Array, w: number, h: number, extra: Record<string, unknown> = {}) => (ctx: PDFContext) =>
  PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: w, Height: h, BitsPerComponent: 1, ColorSpace: 'DeviceGray', Filter: 'FlateDecode', ...extra } as never), deflate(data))
const g4Image = (data: Uint8Array, w: number, h: number, extra: Record<string, unknown> = {}) => (ctx: PDFContext) =>
  PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: w, Height: h, BitsPerComponent: 1, ColorSpace: 'DeviceGray', Filter: 'CCITTFaxDecode', DecodeParms: { K: -1, Columns: w, Rows: h }, ...extra } as never), encodeG4(data, w, h))

async function images(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes)
  return doc.context.enumerateIndirectObjects()
    .filter(([, o]) => o instanceof PDFRawStream && o.dict.get(N('Subtype')) === N('Image'))
    .map(([, o]) => {
      const s = o as PDFRawStream
      const n = (k: string) => (s.dict.lookup(N(k)) as PDFNumber | undefined)?.asNumber()
      return { w: n('Width')!, h: n('Height')!, filter: String(s.dict.get(N('Filter'))), dict: s.dict, len: s.contents.length }
    })
}

const compress = (bytes: Uint8Array, level: CompressionLevel) => compressPdf({ name: 'bw.pdf', bytes }, level, nodeCodec)

// ───────────────────────────────────────────────────────────────────────────────────────────────

describe('Group 4 encoder (decoded by PDF.js, every pixel compared)', () => {
  const r = rng(3)
  const cases: [string, number, number, (x: number, y: number) => boolean][] = [
    ['all white', 64, 16, () => true],
    ['all black', 100, 9, () => false],
    ['random noise (every mode, short runs)', 203, 61, () => r() < 0.5],
    ['width not a multiple of 8', 13, 11, (x, y) => (x + y) % 3 !== 0],
    ['one pixel wide', 1, 40, (_, y) => y % 2 === 0],
    ['vertical stripes (vertical mode V0)', 160, 30, (x) => Math.floor(x / 7) % 2 === 0],
    ['diagonals (vertical modes ±1…±3)', 200, 60, (x, y) => (x + y * ((y % 7) - 3)) % 23 < 9],
    ['shapes that end above the coding line (pass mode)', 240, 50, (x, y) => !(y % 10 < 5 && x % 40 > 10 && x % 40 < 20) && !(y % 10 >= 5 && x % 60 > 30 && x % 60 < 33)],
    ['runs of every make-up length up to 2560+', 6000, 12, (x, y) => Math.floor(x / [64, 127, 1728, 1791, 1792, 2560, 2561, 5000, 63, 1, 2, 3][y]) % 2 === 1],
    ['a run longer than 2560 in both colours', 5800, 4, (x, y) => (y < 2 ? x < 2700 : x >= 2700)],
    ['text-like strokes', 400, 120, (x, y) => !((x * x + y * 13) % 97 < 9 || (x % 211 > 100 && y % 31 < 3))],
  ]
  for (const [name, w, h, f] of cases) {
    it(name, async () => {
      const data = bits(w, h, f)
      const a = await imagePdf(w, h, flateImage(data, w, h))
      const b = await imagePdf(w, h, g4Image(data, w, h))
      expect(meanDiff(await renderPage(a, 1, 1), await renderPage(b, 1, 1))).toBe(0)
    }, 60_000)
  }

  it('ends with EOFB (end of block)', () => {
    const w = 2000, h = 300
    const page = bits(w, h, (x, y) => !(y % 40 > 20 && y % 40 < 32 && (x * 7 + y) % 23 < 6))
    const g4 = encodeG4(page, w, h)
    // EOFB: two EOLs (000000000001 000000000001) at the end, then padding.
    const tail = Array.from(g4.slice(-4), (b) => b.toString(2).padStart(8, '0')).join('')
    expect(tail.replace(/0+$/, '')).toMatch(/0000000000010{11}1$/)
  })

  it('rejects data that is too short', () => {
    expect(() => encodeG4(new Uint8Array(3), 64, 2)).toThrow()
  })
})

describe('black-and-white resampler', () => {
  it('produces the requested size with clean padding bits', () => {
    const src = bits(1000, 400, () => false)
    const out = downsampleBilevel(src, 1000, 400, 413, 165, 0)
    expect(out.length).toBe(((413 + 7) >> 3) * 165)
    // Last byte of each row: only 413 % 8 = 5 meaningful bits.
    for (let y = 0; y < 165; y++) expect(out[y * 52 + 51] & 0b111).toBe(0)
  })

  it('keeps one-pixel lines through a 2.4× reduction (360 → 150 dpi)', () => {
    const w = 720, h = 720
    // White paper (1), with a 1-pixel black (0) horizontal and vertical line.
    const src = bits(w, h, (x, y) => !(y === 301 || x === 457))
    const ow = 300, oh = 300
    const out = downsampleBilevel(src, w, h, ow, oh, 0)
    const row = Math.floor(301 / 2.4)
    const col = Math.floor(457 / 2.4)
    let rowInk = 0, colInk = 0
    for (let i = 0; i < ow; i++) { rowInk += 1 - bit(out, ow, i, row); colInk += 1 - bit(out, ow, col, i) }
    expect(rowInk).toBeGreaterThan(ow * 0.95)
    expect(colInk).toBeGreaterThan(oh * 0.95)
  })

  it('keeps isolated specks below a third of an output pixel out', () => {
    const w = 300, h = 300
    const src = bits(w, h, (x, y) => !(x % 30 === 0 && y % 30 === 0)) // 1 ink pixel per 30×30
    const out = downsampleBilevel(src, w, h, 100, 100, 0)
    let ink = 0
    for (let y = 0; y < 100; y++) for (let x = 0; x < 100; x++) ink += 1 - bit(out, 100, x, y)
    expect(ink).toBe(0)
  })

  it('honours which sample value is ink (inverted images)', () => {
    // Ink is 1 here: a solid ink block must stay ink, and paper stays paper.
    const src = bits(240, 240, (x, y) => x < 120 && y < 120)
    const out = downsampleBilevel(src, 240, 240, 100, 100, 1)
    expect(bit(out, 100, 10, 10)).toBe(1)
    expect(bit(out, 100, 90, 90)).toBe(0)
  })
})

describe('Compress PDF with black-and-white scans', () => {
  const scan = () => fixture('compress/scan-bw.pdf')

  it('Lossless stores the scan as Group 4 with every pixel kept', async () => {
    const r = await compress(scan(), 'lossless')
    expect(r.report.recompressed).toBe(1)
    const [img] = await images(r.bytes)
    expect([img.filter, img.w, img.h]).toEqual(['/CCITTFaxDecode', 2480, 3508])
    expect(r.bytes.length).toBeLessThan(scan().length * 0.8)
    expect(meanDiff(await renderPage(scan(), 1, 1), await renderPage(r.bytes, 1, 1))).toBe(0)
    qpdfCheck(r.bytes)
  }, 60_000)

  it('Balanced and Strong reduce it to 150 dpi; it still looks the same at reading size', async () => {
    for (const level of ['balanced', 'strong'] as const) {
      const r = await compress(scan(), level)
      const [img] = await images(r.bytes)
      // A4 at 150 dpi: 1240 × 1754.
      expect(img.filter, level).toBe('/CCITTFaxDecode')
      expect(Math.abs(img.w - 1240), level).toBeLessThanOrEqual(2)
      expect(Math.abs(img.h - 1754), level).toBeLessThanOrEqual(2)
      expect(r.bytes.length, level).toBeLessThan(scan().length * 0.5)
      expect(meanDiff(await renderPage(scan(), 1, 1), await renderPage(r.bytes, 1, 1)), level).toBeLessThan(6)
      qpdfCheck(r.bytes)
    }
  }, 60_000)

  it('Light keeps 300 dpi scans at full resolution', async () => {
    const [img] = await images((await compress(scan(), 'light')).bytes)
    expect([img.w, img.h]).toEqual([2480, 3508])
  }, 60_000)

  it('a scan drawn small is reduced further, by where it’s drawn', async () => {
    const w = 1200, h = 1200
    const data = bits(w, h, speckled((x, y) => (x >> 4) % 2 === (y >> 4) % 2))
    // Drawn 144 pt (2 in) wide: 150 dpi → 300 px.
    const bytes = await imagePdf(w, h, flateImage(data, w, h), [144, 144])
    const [img] = await images((await compress(bytes, 'balanced')).bytes)
    expect(img.w).toBeGreaterThanOrEqual(298)
    expect(img.w).toBeLessThanOrEqual(302)
  }, 60_000)

  it('stencil masks (ImageMask) keep their fill colour and shape', async () => {
    const w = 2400, h = 1600
    const data = await scanBits(w, h)
    const bytes = await imagePdf(w, h, (ctx) => PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ImageMask: true, Filter: 'FlateDecode' } as never), deflate(data)))
    const lossless = await compress(bytes, 'lossless')
    expect(lossless.report, JSON.stringify(lossless.report)).toMatchObject({ recompressed: 1 })
    expect(meanDiff(await renderPage(bytes, 1, 1), await renderPage(lossless.bytes, 1, 1))).toBe(0)
    // The page draws the mask in blue: it must still be blue after re-encoding.
    const out = await renderPage(lossless.bytes, 1, 1)
    let blue = 0
    for (let i = 0; i < out.data.length; i += 4) if (out.data[i] < 50 && out.data[i + 2] > 200) blue++
    expect(blue).toBeGreaterThan(w * h * 0.01)
  }, 60_000)

  it('inverted images (/Decode [1 0]) stay inverted, at full and reduced resolution', async () => {
    const w = 1500, h = 1500
    const data = bits(w, h, speckled((x, y) => (x % 60 < 6) || (y % 45 < 5))) // ink is 1 once inverted
    const bytes = await imagePdf(w, h, flateImage(data, w, h, { Decode: [1, 0] }), [360, 360])
    const lossless = await compress(bytes, 'lossless')
    expect(meanDiff(await renderPage(bytes, 1, 1), await renderPage(lossless.bytes, 1, 1))).toBe(0)
    const balanced = await compress(bytes, 'balanced')
    expect((await images(balanced.bytes))[0].w).toBeLessThan(w)
    expect(meanDiff(await renderPage(bytes, 1, 1), await renderPage(balanced.bytes, 1, 1))).toBeLessThan(15)
  }, 60_000)

  it('PNG-predicted and uncompressed 1-bit images are read correctly', async () => {
    const w = 2400, h = 1600
    const data = await scanBits(w, h)
    const rb = (w + 7) >> 3
    // PNG "Up" predictor on every row.
    const predicted = new Uint8Array((rb + 1) * h)
    for (let y = 0; y < h; y++) {
      predicted[y * (rb + 1)] = 2
      for (let i = 0; i < rb; i++) predicted[y * (rb + 1) + 1 + i] = (data[y * rb + i] - (y ? data[(y - 1) * rb + i] : 0)) & 0xff
    }
    const viaPredictor = await imagePdf(w, h, (ctx) => PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: w, Height: h, BitsPerComponent: 1, ColorSpace: 'DeviceGray', Filter: 'FlateDecode', DecodeParms: { Predictor: 15, Colors: 1, BitsPerComponent: 1, Columns: w } } as never), deflate(predicted)))
    const raw = await imagePdf(w, h, (ctx) => PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: w, Height: h, BitsPerComponent: 1, ColorSpace: 'DeviceGray' } as never), data))
    for (const bytes of [viaPredictor, raw]) {
      const out = await compress(bytes, 'lossless')
      expect(out.report, JSON.stringify(out.report)).toMatchObject({ recompressed: 1 })
      expect(meanDiff(await renderPage(bytes, 1, 1), await renderPage(out.bytes, 1, 1))).toBe(0)
    }
  }, 60_000)

  it('two-colour palette images are re-encoded exactly but never resized', async () => {
    const w = 2400, h = 1600
    const data = await scanBits(w, h)
    // Red and blue palette, drawn small enough that a greyscale scan would be resized.
    const src = await imagePdf(w, h, (ctx) => {
      const s = flateImage(data, w, h)(ctx)
      s.dict.set(N('ColorSpace'), ctx.obj([N('Indexed'), N('DeviceRGB'), 1, PDFHexString.of('FF00000000FF')]))
      return s
    }, [240, 160])
    const r = await compress(src, 'balanced')
    expect(r.report, JSON.stringify(r.report)).toMatchObject({ recompressed: 1 })
    const [img] = await images(r.bytes)
    expect([img.filter, img.w, img.h]).toEqual(['/CCITTFaxDecode', w, h])
    expect(meanDiff(await renderPage(src, 1, 1), await renderPage(r.bytes, 1, 1))).toBe(0)
  }, 60_000)

  it('images already in Group 4 are left exactly as they were', async () => {
    const w = 800, h = 800
    const data = bits(w, h, (x, y) => (x * y) % 7 !== 0)
    const bytes = await imagePdf(w, h, g4Image(data, w, h))
    const r = await compress(bytes, 'strong')
    expect(r.report.recompressed).toBe(0)
    expect(r.report.skipped.noGain).toBe(1)
  }, 60_000)

  it('1-bit images with three colour components are not treated as black-and-white', async () => {
    const w = 400, h = 300
    const data = new Uint8Array(Math.ceil((w * 3) / 8) * h).fill(0x5a)
    const bytes = await imagePdf(w, h, flateImage(data, w, h, { ColorSpace: 'DeviceRGB' }))
    const r = await compress(bytes, 'balanced')
    expect(r.report.recompressed).toBe(0)
    const [img] = await images(r.unchanged ? bytes : r.bytes)
    expect(img.filter).toBe('/FlateDecode')
  }, 60_000)

  it('broken image data is left as it was', async () => {
    const w = 900, h = 900
    const junk = new Uint8Array(20_000).map((_, i) => (i * 131) & 0xff)
    const bytes = await imagePdf(w, h, (ctx) => PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: w, Height: h, BitsPerComponent: 1, ColorSpace: 'DeviceGray', Filter: 'FlateDecode' } as never), junk))
    const r = await compress(bytes, 'balanced')
    expect(r.report.recompressed).toBe(0)
    expect(r.report.skipped.decodeFailed + r.report.skipped.encoding).toBe(1)
  }, 60_000)

  it('a multi-page scan keeps its page count and any text layer', async () => {
    const src = await PDFDocument.create()
    const one = await PDFDocument.load(scan())
    for (let i = 0; i < 3; i++) {
      const [p] = await src.copyPages(one, [0])
      src.addPage(p)
    }
    const font = await src.embedFont('Helvetica')
    src.getPage(1).drawText('Searchable OCR layer', { x: 40, y: 40, size: 10, font, opacity: 0 })
    const bytes = await src.save()
    const r = await compress(bytes, 'balanced')
    const out = await PDFDocument.load(r.bytes)
    expect(out.getPageCount()).toBe(3)
    expect((await pageTexts(r.bytes))[1]).toContain('Searchable OCR layer')
  }, 60_000)
})
