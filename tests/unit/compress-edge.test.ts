/**
 * Edge cases for Compress PDF: the content-stream reader, sizing by drawn resolution, JPEG 2000,
 * duplicate merging, lossless stream repacking, skip reasons and the overall contract
 * (never bigger, report adds up, text and pages survive).
 */
import { describe, expect, it } from 'vitest'
import { deflate } from 'pako'
import { PDFArray, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, decodePDFRawStream, type PDFContext, type PDFPage } from 'pdf-lib'
import { compressPdf, mergeDuplicateStreams, removeUnreachable, undoPngPredictor, type CompressionLevel, type ImageCodec } from '../../src/lib/pdf/compress'
import { imagePlacements, scanContent } from '../../src/lib/pdf/placements'
import { decodeJpx } from '../../src/lib/pdf/jpx'
import { fixture, qpdfCheck } from './helpers'
import { nodeCodec } from './node-codec'
import { meanDiff, pageTexts, renderPage } from './render'

const N = (s: string) => PDFName.of(s)
const enc = (s: string) => new TextEncoder().encode(s)
const BIG = { w: 1800, h: 1200 } // tests/fixtures/big.jpg

/** Operators (with operands) a content stream yields. */
function ops(src: string): string[] {
  const out: string[] = []
  scanContent(enc(src), (op, args) => out.push(`${op}:${args.join(',')}`))
  return out
}

/** Pseudo-random bytes: incompressible, so image streams stay large enough to be worth re-encoding. */
function noise(n: number, seed = 1): Uint8Array {
  const b = new Uint8Array(n)
  let s = seed
  for (let i = 0; i < n; i++) b[i] = (s = (s * 16807) % 2147483647) & 0xff
  return b
}

/** A smooth RGB gradient with a little noise: photo-like, so JPEG compresses it well. */
function photoPixels(w: number, h: number, comps: 1 | 3 = 3): Uint8Array {
  const px = new Uint8Array(w * h * comps)
  const n = noise(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x
    for (let c = 0; c < comps; c++) px[i * comps + c] = ((x * (c + 1) + y * (3 - c)) % 256 + (n[i] & 15)) & 0xff
  }
  return px
}

/** A one-page PDF with the given raw content and image XObjects (name → ref built by `make`). */
async function build(content: string | string[], make: (doc: PDFDocument, page: PDFPage) => Record<string, PDFRef> = () => ({})) {
  const doc = await PDFDocument.create()
  const page = doc.addPage([595, 842])
  for (const [name, ref] of Object.entries(make(doc, page))) page.node.setXObject(N(name), ref)
  const parts = (Array.isArray(content) ? content : [content]).map((c) => doc.context.register(doc.context.stream(c)))
  page.node.set(N('Contents'), parts.length === 1 ? parts[0] : doc.context.obj(parts))
  return { doc, bytes: await doc.save() }
}

const jpgRef = async (doc: PDFDocument, file = 'big.jpg') => (await doc.embedJpg(fixture(file))).ref

/** An image XObject from raw pixels, deflated, with extra dictionary entries. */
function rawImage(ctx: PDFContext, w: number, h: number, extra: Record<string, unknown> = {}, pixels?: Uint8Array) {
  const data = pixels ?? photoPixels(w, h)
  return ctx.register(PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'FlateDecode', ...extra } as never), deflate(data)))
}

function jpxImage(ctx: PDFContext, bytes: Uint8Array, extra: Record<string, unknown> = { ColorSpace: 'DeviceRGB' }) {
  return ctx.register(ctx.stream(bytes, { Type: 'XObject', Subtype: 'Image', Width: 900, Height: 600, BitsPerComponent: 8, Filter: 'JPXDecode', ...extra } as never))
}

/** Images in a compressed file, in object order. */
async function images(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes)
  return doc.context.enumerateIndirectObjects()
    .filter(([, o]) => o instanceof PDFRawStream && o.dict.get(N('Subtype')) === N('Image'))
    .map(([ref, o]) => {
      const s = o as PDFRawStream
      const n = (k: string) => (s.dict.lookup(N(k)) as PDFNumber | undefined)?.asNumber()
      return { ref: ref.toString(), w: n('Width')!, h: n('Height')!, filter: String(s.dict.get(N('Filter'))), cs: String(s.dict.get(N('ColorSpace'))), bytes: s.contents }
    })
}

const compress = (bytes: Uint8Array, level: CompressionLevel, codec: ImageCodec | null = nodeCodec) => compressPdf({ name: 't.pdf', bytes }, level, codec)

// ───────────────────────────────────────────────────────────────────────────────────────────────

describe('content-stream reader', () => {
  it('reads numbers in every PDF form (.5, -3., +2, 0.25)', () => {
    expect(ops('.5 -3. +2 0.25 -.75 cm')).toEqual(['cm:0.5,-3,2,0.25,-0.75'])
  })

  it('passes over hex strings, arrays and marked-content dictionaries', () => {
    expect(ops('<48656c6c6f> Tj [(a) -20 (b)] TJ /P <</MCID 3>> BDC /Im Do EMC')).toEqual([
      'Tj:', 'TJ:,-20,', 'BDC:/P,/MCID,3', 'Do:/Im', 'EMC:',
    ])
  })

  it('decodes #xx escapes in names', () => {
    expect(ops('/Im#5F1 Do /A#20B Do')).toEqual(['Do:/Im_1', 'Do:/A B'])
  })

  it('does not mistake operators hidden in strings or comments', () => {
    expect(ops('(q 1 0 0 1 0 0 cm /X Do) Tj % Q /Y Do\n(\\(Q\\)) Tj')).toEqual(['Tj:', 'Tj:'])
  })

  it('skips inline-image data even when it contains "EI" and "Do"', () => {
    expect(ops('BI /W 4 /H 1 /BPC 8 /CS /G ID EIDo /X Do\x01 EI /Im Do')).toEqual(['Do:/Im'])
  })

  it('survives truncated content without throwing', () => {
    for (const src of ['q 1 0 0 1 0 0 cm (unterminated', '<4865', 'BI /W 2 ID \x00\x01', '/Im', '1 2 3', '']) {
      expect(() => ops(src), src).not.toThrow()
    }
  })
})

describe('where images are drawn', () => {
  const placedSize = async (content: string | string[], make: Parameters<typeof build>[1]) => {
    const { bytes } = await build(content, make)
    return [...imagePlacements(await PDFDocument.load(bytes)).values()]
  }

  it('rotated placements are measured along the image’s own axes', async () => {
    const [p] = await placedSize('q 0 200 -100 0 300 100 cm /Im Do Q', (doc) => ({ Im: rawImage(doc.context, 64, 64) }))
    expect(p.w).toBeCloseTo(200)
    expect(p.h).toBeCloseTo(100)
  })

  it('Q restores the size in effect before q', async () => {
    const [p] = await placedSize('q 5 0 0 5 0 0 cm Q 100 0 0 50 0 0 cm /Im Do', (doc) => ({ Im: rawImage(doc.context, 64, 64) }))
    expect([p.w, p.h]).toEqual([100, 50])
  })

  it('nested transforms multiply', async () => {
    const [p] = await placedSize('q 2 0 0 2 0 0 cm q 50 0 0 30 10 10 cm /Im Do Q Q', (doc) => ({ Im: rawImage(doc.context, 64, 64) }))
    expect([p.w, p.h]).toEqual([100, 60])
  })

  it('an image drawn twice keeps its largest size', async () => {
    const [p] = await placedSize('q 40 0 0 40 0 0 cm /Im Do Q q 300 0 0 200 0 0 cm /Im Do Q q 10 0 0 10 0 0 cm /Im Do Q', (doc) => ({ Im: rawImage(doc.context, 64, 64) }))
    expect([p.w, p.h]).toEqual([300, 200])
  })

  it('page content split over several streams is read as one', async () => {
    // A content array may be split between any two tokens — here between the operands and "cm".
    const [p] = await placedSize(['q 300 0 0 150', '0 0 cm', '/Im Do Q'], (doc) => ({ Im: rawImage(doc.context, 64, 64) }))
    expect([p.w, p.h]).toEqual([300, 150])
  })

  it('a form’s /Matrix scales what it draws', async () => {
    const [p] = await placedSize('q 1 0 0 1 0 0 cm /Fm Do Q', (doc) => {
      const im = rawImage(doc.context, 64, 64)
      const form = doc.context.register(doc.context.stream('q 100 0 0 80 0 0 cm /Im Do Q', {
        Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1000, 1000], Matrix: [3, 0, 0, 2, 0, 0], Resources: { XObject: { Im: im } },
      } as never))
      return { Fm: form }
    })
    expect([p.w, p.h]).toEqual([300, 160])
  })

  it('a form that draws itself does not loop forever', async () => {
    const { doc, bytes } = await build('/Fm Do', (d) => {
      const im = rawImage(d.context, 64, 64)
      const formRef = d.context.nextRef()
      d.context.assign(formRef, d.context.stream('q 0.5 0 0 0.5 0 0 cm /Fm Do 100 0 0 100 0 0 cm /Im Do Q', {
        Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1000, 1000], Resources: { XObject: { Fm: formRef, Im: im } },
      } as never))
      return { Fm: formRef }
    })
    void doc
    const t = performance.now()
    const placed = [...imagePlacements(await PDFDocument.load(bytes)).values()]
    expect(performance.now() - t).toBeLessThan(5000)
    expect(placed).toHaveLength(1)
    // The form scales by 0.5 before drawing the image at 100: the outermost (largest) use is 50 pt.
    expect(placed[0].w).toBeCloseTo(50)
  })

  it('names missing from the resources and non-image XObjects are ignored', async () => {
    const placed = await placedSize('q 100 0 0 100 0 0 cm /Nope Do /Im Do Q', (doc) => ({ Im: rawImage(doc.context, 64, 64) }))
    expect(placed).toHaveLength(1)
  })

  it('images drawn only in annotations are not found (treated as unknown size)', async () => {
    const { bytes } = await build('', (doc, page) => {
      const im = rawImage(doc.context, 64, 64)
      const ap = doc.context.register(doc.context.stream('q 50 0 0 50 0 0 cm /Im Do Q', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 50, 50], Resources: { XObject: { Im: im } } } as never))
      const annot = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [0, 0, 50, 50], AP: { N: ap } } as never))
      page.node.set(N('Annots'), doc.context.obj([annot]))
      return {}
    })
    expect(imagePlacements(await PDFDocument.load(bytes)).size).toBe(0)
  })

  it('resources inherited from the page tree are used', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([595, 842])
    const im = rawImage(doc.context, 64, 64)
    const pages = doc.catalog.lookup(N('Pages')) as never as { set: (k: PDFName, v: unknown) => void }
    pages.set(N('Resources'), doc.context.obj({ XObject: { Im: im } }))
    page.node.delete(N('Resources'))
    page.node.set(N('Contents'), doc.context.register(doc.context.stream('q 120 0 0 90 0 0 cm /Im Do Q')))
    const placed = [...imagePlacements(await PDFDocument.load(await doc.save())).values()]
    expect(placed.map((p) => [p.w, p.h])).toEqual([[120, 90]])
  })
})

describe('sizing photos by drawn resolution', () => {
  async function photoAt(w: number, h: number, page: [number, number] = [595, 842]) {
    const doc = await PDFDocument.create()
    const jpg = await doc.embedJpg(fixture('big.jpg'))
    doc.addPage(page).drawImage(jpg, { x: 0, y: 0, width: w, height: h })
    return doc.save()
  }

  it('a photo drawn close to its native resolution is not resized', async () => {
    // 1800 px over 864 pt (12 in) = 150 dpi: exactly Balanced's target, so no resize.
    const r = await compress(await photoAt(864, 576, [900, 600]), 'balanced')
    const [img] = await images(r.bytes)
    expect([img.w, img.h]).toEqual([BIG.w, BIG.h])
  }, 60_000)

  it('a resize that would drop less than a fifth per side is not worth it', async () => {
    // 1800 px over 1000 pt ≈ 130 dpi: 150/130 > 1, nothing to drop at Balanced; at Strong (100 dpi) k ≈ 0.77 → resized.
    const bytes = await photoAt(1000, 667, [1000, 667])
    const balanced = (await images((await compress(bytes, 'balanced')).bytes))[0]
    expect(balanced.w).toBe(BIG.w)
    const strong = (await images((await compress(bytes, 'strong')).bytes))[0]
    expect(strong.w).toBeLessThanOrEqual(1500)
  }, 60_000)

  it('a photo drawn larger than its pixels is never upscaled', async () => {
    const r = await compress(await photoAt(2400, 1600, [2400, 1600]), 'light')
    const [img] = await images(r.bytes)
    expect(img.w).toBeLessThanOrEqual(BIG.w)
  }, 60_000)

  it('a photo drawn as a tiny thumbnail keeps at least 16 px', async () => {
    const r = await compress(await photoAt(3, 2), 'strong')
    const [img] = await images(r.bytes)
    expect(Math.max(img.w, img.h)).toBeGreaterThanOrEqual(16)
    expect(img.w).toBeLessThan(100)
  }, 60_000)

  it('an image whose size on the page is unknown still gets the level’s pixel limit', async () => {
    // Drawn only in an annotation appearance: Strong caps it at 1500 px, no further.
    const doc = await PDFDocument.create()
    const page = doc.addPage([595, 842])
    const im = await jpgRef(doc)
    const ap = doc.context.register(doc.context.stream('q 30 0 0 20 0 0 cm /Im Do Q', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 30, 20], Resources: { XObject: { Im: im } } } as never))
    page.node.set(N('Annots'), doc.context.obj([doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [0, 0, 30, 20], AP: { N: ap } } as never))]))
    const r = await compress(await doc.save(), 'strong')
    const [img] = await images(r.bytes)
    expect(img.w).toBe(1500)
  }, 60_000)

  it('each level’s output is no larger than the gentler level’s', async () => {
    const bytes = await photoAt(300, 200)
    const sizes: number[] = []
    for (const level of ['lossless', 'light', 'balanced', 'strong'] as const) sizes.push((await compress(bytes, level)).bytes.length)
    for (let i = 1; i < sizes.length; i++) expect(sizes[i], String(sizes)).toBeLessThanOrEqual(sizes[i - 1])
  }, 60_000)

  it('lossless raw images drawn small are downsampled at Balanced and look the same', async () => {
    const { bytes } = await build('q 144 0 0 96 50 600 cm /Im Do Q', (doc) => ({ Im: rawImage(doc.context, 1200, 800) }))
    const r = await compress(bytes, 'balanced')
    const [img] = await images(r.bytes)
    expect(img.filter).toBe('/DCTDecode')
    expect(img.w).toBeLessThanOrEqual(302)
    expect(meanDiff(await renderPage(bytes, 1, 0.5), await renderPage(r.bytes, 1, 0.5))).toBeLessThan(5)
  }, 60_000)
})

describe('JPEG 2000', () => {
  const j2k = () => fixture('compress/photo.j2k')

  it('decodes to the codestream’s size and components', async () => {
    const img = await decodeJpx(j2k())
    expect(img).not.toBeNull()
    expect([img!.width, img!.height, img!.comps]).toEqual([900, 600, 3])
    expect(img!.pixels.length).toBe(900 * 600 * 3)
  })

  it('refuses a colour space that disagrees with the codestream (grey asked of an RGB image)', async () => {
    expect(await decodeJpx(j2k(), 1)).toBeNull()
  })

  it('a corrupt codestream is left exactly as it was, and the file stays valid', async () => {
    const broken = j2k().slice(0, 4000)
    const { bytes } = await build('q 540 0 0 360 27 400 cm /Jp Do Q', (doc) => ({ Jp: jpxImage(doc.context, broken) }))
    const r = await compress(bytes, 'strong')
    expect(r.report.recompressed).toBe(0)
    const out = r.unchanged ? bytes : r.bytes
    const [img] = await images(out)
    expect(img.filter).toBe('/JPXDecode')
    expect(img.bytes).toEqual(broken)
    qpdfCheck(out)
  }, 60_000)

  it('alpha inside the codestream (SMaskInData) is skipped as transparency', async () => {
    const { bytes } = await build('q 540 0 0 360 27 400 cm /Jp Do Q', (doc) => ({ Jp: jpxImage(doc.context, j2k(), { ColorSpace: 'DeviceRGB', SMaskInData: 1 }) }))
    const r = await compress(bytes, 'strong')
    expect(r.report.skipped.transparency).toBe(1)
    expect(r.report.recompressed).toBe(0)
  }, 60_000)

  it('without a /ColorSpace, the codestream’s own colours are used and the result is RGB', async () => {
    const { bytes } = await build('q 540 0 0 360 27 400 cm /Jp Do Q', (doc) => ({ Jp: jpxImage(doc.context, j2k(), {}) }))
    const r = await compress(bytes, 'balanced')
    expect(r.report.recompressed).toBe(1)
    const [img] = await images(r.bytes)
    expect([img.filter, img.cs]).toEqual(['/DCTDecode', '/DeviceRGB'])
    expect(meanDiff(await renderPage(bytes, 1, 0.5), await renderPage(r.bytes, 1, 0.5))).toBeLessThan(5)
  }, 60_000)

  it('is resized to the drawn resolution like any photo', async () => {
    // 900 px drawn 2 inches wide: Strong (100 dpi) → about 200 px.
    const { bytes } = await build('q 144 0 0 96 27 400 cm /Jp Do Q', (doc) => ({ Jp: jpxImage(doc.context, j2k()) }))
    const [img] = await images((await compress(bytes, 'strong')).bytes)
    expect(img.w).toBeGreaterThanOrEqual(198)
    expect(img.w).toBeLessThanOrEqual(202)
  }, 60_000)

  it('Lossless leaves it untouched, and a codec without JPEG 2000 support skips it', async () => {
    const { bytes } = await build('q 540 0 0 360 27 400 cm /Jp Do Q', (doc) => ({ Jp: jpxImage(doc.context, j2k()) }))
    const lossless = await compress(bytes, 'lossless')
    expect(lossless.report.skipped.losslessMode).toBe(1)
    const { decodeJpx: _, ...noJpx } = nodeCodec
    const r = await compress(bytes, 'strong', noJpx)
    expect(r.report.skipped.encoding).toBe(1)
    expect((await images(r.unchanged ? bytes : r.bytes))[0].filter).toBe('/JPXDecode')
  }, 60_000)
})

describe('duplicate streams', () => {
  const stream = (ctx: PDFContext, data: Uint8Array, dict: Record<string, unknown> = {}) => ctx.register(PDFRawStream.of(ctx.obj(dict as never), data))
  const hold = (doc: PDFDocument, refs: PDFRef[]) => doc.catalog.set(N('Keep'), doc.context.obj(refs))

  it('identical bytes with different dictionaries are kept apart', async () => {
    const doc = await PDFDocument.create()
    const data = noise(4000)
    hold(doc, [stream(doc.context, data, { Width: 10 }), stream(doc.context, data, { Width: 20 })])
    expect(mergeDuplicateStreams(doc.context)).toBe(0)
  })

  it('same length and dictionary but different bytes are kept apart', async () => {
    const doc = await PDFDocument.create()
    const a = noise(4000, 1)
    const b = a.slice()
    b[3999] ^= 1
    hold(doc, [stream(doc.context, a), stream(doc.context, b)])
    expect(mergeDuplicateStreams(doc.context)).toBe(0)
  })

  it('tiny streams are not worth merging', async () => {
    const doc = await PDFDocument.create()
    const data = noise(300)
    hold(doc, [stream(doc.context, data), stream(doc.context, data)])
    expect(mergeDuplicateStreams(doc.context)).toBe(0)
  })

  it('every reference is redirected — in arrays, nested dictionaries and stream dictionaries', async () => {
    const doc = await PDFDocument.create()
    const data = noise(4000)
    const [a, b, c] = [0, 1, 2].map(() => stream(doc.context, data))
    doc.catalog.set(N('Arr'), doc.context.obj([b]))
    doc.catalog.set(N('Deep'), doc.context.obj({ X: { Y: [c] } } as never))
    const holder = stream(doc.context, noise(600, 9), { Ref: b })
    hold(doc, [a, holder])
    expect(mergeDuplicateStreams(doc.context)).toBe(2)
    expect(removeUnreachable(doc.context)).toBe(2)
    const out = await PDFDocument.load(await doc.save())
    const refsTo = (o: unknown) => String(o)
    expect(refsTo((out.catalog.lookup(N('Arr')) as PDFArray).get(0))).toBe(a.toString())
    expect(refsTo(((out.catalog.lookup(N('Deep')) as never as { lookup: (k: PDFName) => { lookup: (k: PDFName) => PDFArray } }).lookup(N('X')).lookup(N('Y'))).get(0))).toBe(a.toString())
    const h = out.context.lookup(holder) as PDFRawStream
    expect(String(h.dict.get(N('Ref')))).toBe(a.toString())
  })

  it('images whose soft masks are duplicates merge too (second round)', async () => {
    const doc = await PDFDocument.create()
    const mask = noise(2000, 3)
    const pix = noise(6000, 4)
    const imgs = [0, 1].map(() => {
      const sm = stream(doc.context, mask, { Type: 'XObject', Subtype: 'Image', Width: 50, Height: 40, ColorSpace: 'DeviceGray', BitsPerComponent: 8 })
      return stream(doc.context, pix, { Type: 'XObject', Subtype: 'Image', Width: 50, Height: 40, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, SMask: sm })
    })
    hold(doc, imgs)
    expect(mergeDuplicateStreams(doc.context)).toBe(2)
  })

  it('the same photo on many pages renders identically after merging', async () => {
    const doc = await PDFDocument.create()
    for (let i = 0; i < 6; i++) doc.addPage([400, 300]).drawImage(await doc.embedJpg(fixture('photo.jpg')), { x: 10 + i * 5, y: 10, width: 300, height: 225 })
    const src = await doc.save()
    const r = await compress(src, 'lossless', null)
    expect(await images(r.bytes)).toHaveLength(1)
    for (const p of [1, 3, 6]) expect(meanDiff(await renderPage(src, p, 0.5), await renderPage(r.bytes, p, 0.5))).toBe(0)
    qpdfCheck(r.bytes)
  }, 60_000)
})

describe('lossless stream repacking', () => {
  async function withStream(make: (ctx: PDFContext) => PDFRawStream) {
    const doc = await PDFDocument.create()
    doc.addPage()
    const ref = doc.context.register(make(doc.context))
    doc.catalog.set(N('Extra'), ref)
    const bytes = await doc.save()
    const r = await compress(bytes, 'lossless', null)
    const out = await PDFDocument.load(r.unchanged ? bytes : r.bytes)
    return out.catalog.lookup(N('Extra')) as PDFRawStream
  }
  const text = Array.from({ length: 2000 }, (_, i) => `${i} 0 0 ${i % 9} re f`).join('\n')

  it('uncompressed streams are deflated, content unchanged', async () => {
    const s = await withStream((ctx) => PDFRawStream.of(ctx.obj({}), enc(text)))
    expect(s.dict.get(N('Filter'))).toBe(N('FlateDecode'))
    expect(new TextDecoder().decode(decodePDFRawStream(s).decode())).toBe(text)
  })

  it('streams already at the strongest setting are left byte for byte', async () => {
    const strong = deflate(enc(text), { level: 9 })
    const s = await withStream((ctx) => PDFRawStream.of(ctx.obj({ Filter: 'FlateDecode' }), strong))
    expect(s.contents).toEqual(strong)
  })

  it('streams with a predictor (DecodeParms) are left alone', async () => {
    const weak = deflate(enc(text), { level: 1 })
    const s = await withStream((ctx) => PDFRawStream.of(ctx.obj({ Filter: 'FlateDecode', DecodeParms: { Predictor: 12, Columns: 4 } } as never), weak))
    expect(s.contents).toEqual(weak)
  })

  it('filter chains and other filters are left alone', async () => {
    const weak = deflate(enc(text), { level: 1 })
    const ascii = enc(Array.from(weak, (b) => b.toString(16).padStart(2, '0')).join('') + '>')
    const s = await withStream((ctx) => PDFRawStream.of(ctx.obj({ Filter: ['ASCIIHexDecode', 'FlateDecode'] } as never), ascii))
    expect(s.contents).toEqual(ascii)
  })

  it('a corrupt deflate stream is kept as it was, without failing the whole file', async () => {
    const junk = noise(3000, 5)
    const s = await withStream((ctx) => PDFRawStream.of(ctx.obj({ Filter: 'FlateDecode' }), junk))
    expect(s.contents).toEqual(junk)
  })
})

describe('images that must stay exactly as they are', () => {
  async function skipReason(extra: Record<string, unknown>, pixels?: Uint8Array, w = 400, h = 300) {
    const { bytes } = await build(`q 400 0 0 300 0 0 cm /Im Do Q`, (doc) => ({ Im: rawImage(doc.context, w, h, extra, pixels) }))
    const r = await compress(bytes, 'strong')
    const out = r.unchanged ? bytes : r.bytes
    const [img] = await images(out)
    return { report: r.report, img }
  }

  it('stencil masks (ImageMask) are not re-encoded', async () => {
    const { report, img } = await skipReason({ ImageMask: true, ColorSpace: undefined, BitsPerComponent: 1 }, noise(400 * 300 / 8))
    expect(report.recompressed).toBe(0)
    expect(img.filter).toBe('/FlateDecode')
  })

  it('a /Decode array (inverted or remapped colours) is not re-encoded', async () => {
    const { report } = await skipReason({ Decode: [1, 0, 1, 0, 1, 0] })
    expect(report.skipped.encoding).toBe(1)
  })

  it('Indexed (palette) images are skipped for their colour space', async () => {
    const { report } = await skipReason({ ColorSpace: ['Indexed', 'DeviceRGB', 255, noise(768) as never] as never, }, noise(400 * 300), 400, 300)
    expect(report.skipped.colourSpace).toBe(1)
  })

  it('16-bit images are skipped', async () => {
    const { report } = await skipReason({ BitsPerComponent: 16 }, noise(400 * 300 * 6))
    expect(report.skipped.encoding).toBe(1)
  })

  it('small images are not worth re-encoding', async () => {
    const { report } = await skipReason({}, photoPixels(40, 30), 40, 30)
    expect(report.skipped.small).toBe(1)
  })

  it('images that would not shrink by at least 10% are kept', async () => {
    // Pure noise: JPEG at Light quality is bigger than the deflated original… or close enough.
    const { bytes } = await build('q 400 0 0 300 0 0 cm /Im Do Q', (doc) => ({ Im: rawImage(doc.context, 64, 64, {}, noise(64 * 64 * 3)) }))
    const r = await compress(bytes, 'balanced')
    expect(r.report.recompressed + r.report.skipped.noGain + r.report.skipped.small).toBe(1)
    if (r.report.skipped.noGain) expect((await images(r.unchanged ? bytes : r.bytes))[0].filter).toBe('/FlateDecode')
  })

  it('a codec that fails to decode leaves the image as it was', async () => {
    const failing: ImageCodec = {
      recompressJpeg: () => Promise.reject(new Error('boom')),
      encodeRaw: () => Promise.reject(new Error('boom')),
    }
    const { bytes } = await build('q 400 0 0 300 0 0 cm /Im Do Q', (doc) => ({ Im: rawImage(doc.context, 400, 300) }))
    const r = await compress(bytes, 'strong', failing)
    expect(r.report.skipped.decodeFailed).toBe(1)
    expect(r.report.recompressed).toBe(0)
  })
})

describe('overall contract', () => {
  it('progress only moves forward and ends at 100%', async () => {
    const steps: number[] = []
    await compressPdf({ name: 'p.pdf', bytes: fixture('compress/photos.pdf') }, 'balanced', nodeCodec, (p) => steps.push(p))
    expect(steps.length).toBeGreaterThan(2)
    for (let i = 1; i < steps.length; i++) expect(steps[i]).toBeGreaterThanOrEqual(steps[i - 1])
    expect(steps.at(-1)).toBe(1)
  }, 60_000)

  it('the input bytes are never modified', async () => {
    const src = fixture('compress/photos.pdf')
    const copy = src.slice()
    await compress(src, 'strong')
    expect(src).toEqual(copy)
  }, 60_000)

  it('the report adds up on every fixture and level', async () => {
    for (const f of ['photos.pdf', 'mixed-colour.pdf', 'transparent.pdf', 'scan-gray.pdf', 'vector.pdf']) {
      for (const level of ['lossless', 'light', 'balanced', 'strong'] as const) {
        const r = await compress(fixture(`compress/${f}`), level)
        const skipped = Object.values(r.report.skipped).reduce((a, b) => a + b, 0)
        expect(r.report.recompressed + skipped, `${f} ${level}`).toBe(r.report.images)
        expect(r.bytes.length, `${f} ${level}`).toBeLessThanOrEqual(r.originalSize)
        if (r.unchanged) expect(r.imagesRecompressed).toBe(0)
      }
    }
  }, 180_000)

  it('compressing a compressed file again does not grow it or keep degrading it much', async () => {
    const once = await compress(fixture('compress/photos.pdf'), 'strong')
    const twice = await compress(once.bytes, 'strong')
    expect(twice.bytes.length).toBeLessThanOrEqual(once.bytes.length)
    expect(meanDiff(await renderPage(once.bytes, 1, 0.5), await renderPage(twice.bytes, 1, 0.5))).toBeLessThan(4)
    qpdfCheck(twice.bytes)
  }, 60_000)

  it('text is still extractable after the strongest compression', async () => {
    for (const f of ['rich.pdf', 'arabic.pdf', 'text-8p.pdf']) {
      const src = fixture(f)
      const r = await compress(src, 'strong')
      expect(await pageTexts(r.unchanged ? src : r.bytes), f).toEqual(await pageTexts(src))
    }
  }, 120_000)

  it('page count, sizes and rotation are preserved', async () => {
    for (const f of ['rich.pdf', 'text-8p.pdf', 'compress/photos.pdf']) {
      const src = await PDFDocument.load(fixture(f))
      const r = await compress(fixture(f), 'strong')
      const out = await PDFDocument.load(r.unchanged ? fixture(f) : r.bytes)
      expect(out.getPageCount(), f).toBe(src.getPageCount())
      out.getPages().forEach((p, i) => {
        const s = src.getPage(i)
        expect([p.getWidth(), p.getHeight(), p.getRotation().angle], `${f} p${i + 1}`).toEqual([s.getWidth(), s.getHeight(), s.getRotation().angle])
      })
    }
  }, 120_000)

  it('garbage and truncated files fail cleanly or still produce a valid PDF', async () => {
    await expect(compress(fixture('garbage.pdf'), 'balanced')).rejects.toThrow()
    for (const f of ['truncated.pdf']) {
      try {
        const r = await compress(fixture(f), 'balanced')
        if (!r.unchanged) await PDFDocument.load(r.bytes)
      } catch (e) {
        expect(e).toBeInstanceOf(Error)
      }
    }
  }, 60_000)
})

describe('PNG predictors', () => {
  /** Encode rows with a given PNG filter type, as a PDF writer would. */
  function encodeRows(px: Uint8Array, rowLen: number, h: number, bpp: number, type: number): Uint8Array {
    const out = new Uint8Array((rowLen + 1) * h)
    for (let y = 0; y < h; y++) {
      out[y * (rowLen + 1)] = type
      for (let x = 0; x < rowLen; x++) {
        const cur = px[y * rowLen + x]
        const a = x >= bpp ? px[y * rowLen + x - bpp] : 0
        const b = y > 0 ? px[(y - 1) * rowLen + x] : 0
        const c = y > 0 && x >= bpp ? px[(y - 1) * rowLen + x - bpp] : 0
        let pred = 0
        if (type === 1) pred = a
        else if (type === 2) pred = b
        else if (type === 3) pred = (a + b) >> 1
        else if (type === 4) {
          const p = a + b - c
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
        }
        out[y * (rowLen + 1) + 1 + x] = (cur - pred) & 0xff
      }
    }
    return out
  }

  for (const [type, name] of [[0, 'None'], [1, 'Sub'], [2, 'Up'], [3, 'Average'], [4, 'Paeth']] as const) {
    it(`round-trips the ${name} filter (RGB and grey)`, () => {
      for (const bpp of [3, 1]) {
        const w = 17, h = 9
        const px = noise(w * h * bpp, type + 11)
        expect(undoPngPredictor(encodeRows(px, w * bpp, h, bpp, type), w * bpp, h, bpp)).toEqual(px)
      }
    })
  }

  it('mixed filter types per row decode correctly', () => {
    const w = 8, h = 5, bpp = 3, rowLen = w * bpp
    const px = noise(rowLen * h, 42)
    const rows = new Uint8Array((rowLen + 1) * h)
    for (let y = 0; y < h; y++) {
      // Encode the whole image with this row's type, then take that row: the prediction only depends on decoded pixels.
      const full = encodeRows(px, rowLen, h, bpp, y % 5)
      rows.set(full.subarray(y * (rowLen + 1), (y + 1) * (rowLen + 1)), y * (rowLen + 1))
    }
    expect(undoPngPredictor(rows, rowLen, h, bpp)).toEqual(px)
  })

  it('rejects unknown filter types and short data', () => {
    expect(undoPngPredictor(new Uint8Array([7, 1, 2, 3]), 3, 1, 3)).toBeNull()
    expect(undoPngPredictor(new Uint8Array([0, 1, 2]), 3, 1, 3)).toBeNull()
  })
})
