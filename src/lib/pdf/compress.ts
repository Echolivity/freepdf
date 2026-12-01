import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFNull,
  decodePDFRawStream,
  type PDFObject,
  type PDFContext,
} from 'pdf-lib'
import { deflate } from 'pako'
import { loadPdf, saveDoc, noProgress, type NamedBytes, type ProgressFn } from './core'
import { removeUnreachable } from './structure'
import { imagePlacements, type Placement } from './placements'
import { downsampleBilevel, encodeG4 } from './ccitt'
import { msg } from '../../i18n/core'
export { removeUnreachable }

/** 'lossless' never touches image pixels; the other levels re-encode photos (lossy). */
export type CompressionLevel = 'lossless' | 'light' | 'balanced' | 'strong'

export interface EncodedImage {
  bytes: Uint8Array
  width: number
  height: number
}

/**
 * Image re-encoder. In the browser this is backed by OffscreenCanvas (see workers/codec.ts).
 * Output is always an 8-bit RGB baseline JPEG.
 */
export interface ImageCodec {
  recompressJpeg(jpeg: Uint8Array, maxDim: number, quality: number): Promise<EncodedImage | null>
  encodeRaw(pixels: Uint8Array, width: number, height: number, components: 1 | 3, maxDim: number, quality: number): Promise<EncodedImage | null>
  /** JPEG 2000 → 8-bit pixels (see jpx.ts). Without it, JPX images are left as they are. */
  decodeJpx?(bytes: Uint8Array, comps?: 1 | 3): Promise<{ pixels: Uint8Array; width: number; height: number; comps: 1 | 3 } | null>
}

/**
 * `dpi` sizes photos; `bilevelDpi` sizes black-and-white scans (stored as CCITT Group 4, pixels exact
 * when not resized). Black-and-white text breaks up below about 150 dpi, so Strong stops there.
 */
const STRONG_BILEVEL = 150

export const LEVELS: Record<CompressionLevel, { quality: number; maxDim: number; dpi: number; bilevelDpi: number; convertLossless: boolean; lossy: boolean }> = {
  // Repacks the file (object streams, re-deflates streams, drops leftovers and duplicates) and stores
  // black-and-white scans as Group 4. Every pixel is kept.
  lossless: { quality: 1, maxDim: Number.POSITIVE_INFINITY, dpi: Number.POSITIVE_INFINITY, bilevelDpi: Number.POSITIVE_INFINITY, convertLossless: false, lossy: false },
  // Lossless restructuring plus gentle re-encoding of photos (JPEG and JPEG 2000); never below
  // 300 dpi at the size they're drawn, nor below 3500 px.
  light: { quality: 0.85, maxDim: 3500, dpi: 300, bilevelDpi: 300, convertLossless: false, lossy: true },
  // Photos sized to 150 dpi at the size they're drawn (sharp on screen and in ordinary printing).
  balanced: { quality: 0.72, maxDim: 2200, dpi: 150, bilevelDpi: 150, convertLossless: true, lossy: true },
  strong: { quality: 0.55, maxDim: 1500, dpi: 100, bilevelDpi: STRONG_BILEVEL, convertLossless: true, lossy: true },
}

/** Why an image was left exactly as it was. */
export type SkipReason =
  | 'transparency' // has a soft mask / colour-key mask: re-encoding could misalign or flatten it
  | 'colourSpace' // CMYK, Indexed, Lab, Separation… can't round-trip through an RGB canvas faithfully
  | 'keptLossless' // lossless image at the Light level, which only touches photos
  | 'losslessMode' // Lossless level: no image is re-encoded
  | 'small' // too small to be worth it
  | 'encoding' // unusual bit depth, decode array or filter chain
  | 'noGain' // re-encoding didn't save at least 10%
  | 'decodeFailed' // the browser couldn't decode it

export interface CompressReport {
  /** Images found (soft-mask channels are counted as part of their image, not separately). */
  images: number
  recompressed: number
  skipped: Record<SkipReason, number>
  /** Streams that were losslessly (re)compressed smaller: uncompressed data, weakly deflated data, metadata. */
  streamsDeflated: number
  /** Identical streams (images, fonts, drawings) stored more than once, now stored once. */
  duplicatesMerged: number
  /** Unreachable objects (leftovers of earlier edits) removed. */
  objectsRemoved: number
}

export interface CompressResult {
  bytes: Uint8Array
  originalSize: number
  /** True when no smaller version could be produced and the original bytes were returned. */
  unchanged: boolean
  imagesRecompressed: number
  report: CompressReport
}

const emptySkips = (): Record<SkipReason, number> => ({ transparency: 0, colourSpace: 0, keptLossless: 0, losslessMode: 0, small: 0, encoding: 0, noGain: 0, decodeFailed: 0 })

const N = (s: string) => PDFName.of(s)
/** Only bother with images whose stream is at least this large. */
const MIN_IMAGE_BYTES = 12 * 1024
/** Require at least this saving before swapping an image. */
const MIN_GAIN = 0.9

export async function compressPdf(
  input: NamedBytes,
  level: CompressionLevel,
  codec: ImageCodec | null,
  onProgress: ProgressFn = noProgress,
): Promise<CompressResult> {
  const cfg = LEVELS[level]
  const doc = await loadPdf(input.bytes, input.name)
  const ctx = doc.context
  onProgress(0.05, msg('prog.analysing'))

  const report: CompressReport = { images: 0, recompressed: 0, skipped: emptySkips(), streamsDeflated: 0, duplicatesMerged: 0, objectsRemoved: removeUnreachable(ctx) }
  report.duplicatesMerged = mergeDuplicateStreams(ctx)
  if (report.duplicatesMerged) report.objectsRemoved += removeUnreachable(ctx)
  // How large each image is drawn, to size it by resolution rather than pixel count alone.
  let placements = new Map<string, Placement>()
  if (cfg.lossy || Number.isFinite(cfg.bilevelDpi)) {
    try { placements = imagePlacements(doc) } catch { /* unreadable content: fall back to pixel limits */ }
  }
  const pdfa = isPdfA(doc.catalog.lookup(N('Metadata')))

  const entries = ctx.enumerateIndirectObjects()
  // Soft masks are images too, but must stay single-channel; never re-encode them.
  const softMasks = new Set<string>()
  for (const [, obj] of entries) {
    if (obj instanceof PDFRawStream) {
      const sm = obj.dict.get(N('SMask'))
      if (sm instanceof PDFRef) softMasks.add(sm.toString())
    }
  }
  for (let i = 0; i < entries.length; i++) {
    const [ref, obj] = entries[i]
    if (i % 25 === 0) onProgress(0.05 + 0.85 * (i / entries.length), msg('prog.optimising'))
    if (!(obj instanceof PDFRawStream)) continue
    const dict = obj.dict
    if (dict.get(N('Subtype')) === N('Image')) {
      if (softMasks.has(ref.toString())) continue // part of another image
      report.images++
      const placement = placements.get(ref.toString())
      const bilevel = recompressBilevel(ctx, ref, obj, cfg, placement)
      const outcome = bilevel ?? (!cfg.lossy ? 'losslessMode' : codec ? await recompressImage(ctx, ref, obj, codec, cfg, placement) : 'encoding')
      if (outcome === 'ok') report.recompressed++
      else report.skipped[outcome]++
    }
  }
  // Lossless pass over everything that is still deflate-compressed or uncompressed (fonts, page
  // contents, masks, lossless images, metadata), at the strongest setting.
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream && recompressStream(ctx, ref, obj, pdfa)) report.streamsDeflated++
  }

  onProgress(0.93, msg('prog.saving'))
  const bytes = await saveDoc(doc)
  onProgress(1)
  if (bytes.length >= input.bytes.length) {
    return { bytes: input.bytes, originalSize: input.bytes.length, unchanged: true, imagesRecompressed: 0, report }
  }
  return { bytes, originalSize: input.bytes.length, unchanged: false, imagesRecompressed: report.recompressed, report }
}

function filterNames(dict: PDFDict): string[] | null {
  const f = dict.lookup(N('Filter'))
  if (!f) return []
  if (f instanceof PDFName) return [f.decodeText()]
  if (f instanceof PDFArray) {
    const names: string[] = []
    for (const v of f.asArray()) {
      if (!(v instanceof PDFName)) return null
      names.push(v.decodeText())
    }
    return names
  }
  return null
}

/** PDF/A files declare themselves in their XMP metadata (pdfaid); their metadata must stay unfiltered. */
function isPdfA(meta: PDFObject | undefined): boolean {
  if (!(meta instanceof PDFRawStream)) return false
  try {
    const text = new TextDecoder('latin1').decode(decodePDFRawStream(meta).decode())
    return /pdfaid:part/.test(text)
  } catch {
    return true // unreadable: be conservative
  }
}

/**
 * Losslessly recompress a stream at the strongest deflate setting when that saves at least 3%:
 * uncompressed streams, and streams already deflated without a predictor (often at a weaker setting).
 * Metadata is left readable in PDF/A files.
 */
function recompressStream(ctx: PDFContext, ref: PDFRef, stream: PDFRawStream, pdfa: boolean): boolean {
  const dict = stream.dict
  if (stream.contents.length < 256) return false
  const filters = filterNames(dict)
  if (!filters || filters.length > 1 || (filters.length === 1 && filters[0] !== 'FlateDecode')) return false
  if (dict.get(N('DecodeParms'))) return false
  if (dict.get(N('Type')) === N('Metadata') && pdfa) return false
  let raw: Uint8Array
  try {
    raw = filters.length ? decodePDFRawStream(stream).decode() : stream.contents
  } catch {
    return false
  }
  const deflated = deflate(raw, { level: 9 })
  if (deflated.length >= stream.contents.length * 0.97) return false
  dict.set(N('Filter'), N('FlateDecode'))
  ctx.assign(ref, PDFRawStream.of(dict, deflated))
  return true
}

/** FNV-1a over the bytes: a quick key for spotting identical streams (confirmed byte by byte). */
function fnv(bytes: Uint8Array): number {
  let h = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193)
  return h >>> 0
}

/**
 * Streams with identical dictionaries and bytes (the same photo or font embedded on every page) are
 * stored once: every reference to a copy is pointed at the first. Returns how many copies were merged.
 */
export function mergeDuplicateStreams(ctx: PDFContext): number {
  let merged = 0
  // Copies already redirected stay in the file until removeUnreachable; never count them twice.
  const gone = new Set<string>()
  // Two rounds: merging masks or fonts can make the dictionaries that point at them identical too.
  for (let round = 0; round < 2; round++) {
    const seen = new Map<string, PDFRef[]>()
    const replace = new Map<string, PDFRef>()
    for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream) || obj.contents.length < 512 || gone.has(ref.toString())) continue
      const key = `${obj.contents.length}:${fnv(obj.contents)}:${obj.dict.toString()}`
      const same = seen.get(key)
      const match = same?.find((r) => {
        const o = ctx.lookup(r)
        return o instanceof PDFRawStream && o.contents.length === obj.contents.length && o.contents.every((b, i) => b === obj.contents[i])
      })
      if (match) replace.set(ref.toString(), match)
      else seen.set(key, [...(same ?? []), ref])
    }
    if (!replace.size) break
    const swap = (v: PDFObject): PDFObject | null => (v instanceof PDFRef ? replace.get(v.toString()) ?? null : null)
    const visit = (o: PDFObject | undefined, depth = 0) => {
      if (!o || depth > 64) return
      if (o instanceof PDFDict) {
        for (const [k, v] of o.entries()) {
          const r = swap(v)
          if (r) o.set(k, r)
          else visit(v, depth + 1)
        }
      } else if (o instanceof PDFArray) {
        for (let i = 0; i < o.size(); i++) {
          const v = o.get(i)
          const r = swap(v)
          if (r) o.set(i, r)
          else visit(v, depth + 1)
        }
      } else if (o instanceof PDFRawStream) visit(o.dict, depth + 1)
    }
    for (const [, obj] of ctx.enumerateIndirectObjects()) visit(obj)
    for (const k of replace.keys()) gone.add(k)
    merged += replace.size
  }
  return merged
}

function num(dict: PDFDict, key: string): number | undefined {
  const v = dict.lookup(N(key))
  return v instanceof PDFNumber ? v.asNumber() : undefined
}

/** Number of colour components for DeviceGray/DeviceRGB/ICCBased(1|3); null for anything else. */
function components(ctx: PDFContext, dict: PDFDict): { n: 1 | 3; keepColorSpace: boolean } | null {
  const cs = dict.lookup(N('ColorSpace'))
  if (cs === N('DeviceRGB')) return { n: 3, keepColorSpace: true }
  if (cs === N('DeviceGray')) return { n: 1, keepColorSpace: false }
  if (cs instanceof PDFArray && cs.size() === 2 && cs.lookup(0) === N('ICCBased')) {
    const icc = ctx.lookup(cs.get(1))
    const n = icc instanceof PDFStream ? num(icc.dict, 'N') : undefined
    if (n === 3) return { n: 3, keepColorSpace: true }
    if (n === 1) return { n: 1, keepColorSpace: false }
  }
  return null
}

async function recompressImage(
  ctx: PDFContext,
  ref: PDFRef,
  stream: PDFRawStream,
  codec: ImageCodec,
  cfg: (typeof LEVELS)[CompressionLevel],
  placement?: Placement,
): Promise<'ok' | SkipReason> {
  const dict = stream.dict
  // A soft mask (or a stencil-mask stream) is mapped onto the image's area whatever either one's pixel
  // size, so the colour image can be re-encoded and resized on its own; the mask is kept as it is.
  // Colour-key masks (/Mask [ranges]) match exact colours that lossy encoding would change, and
  // SMaskInData keeps the alpha inside a JPEG 2000 stream: those stay untouched.
  if (dict.lookup(N('Mask')) instanceof PDFArray || dict.lookup(N('SMaskInData'))) return 'transparency'
  if (dict.lookup(N('ImageMask'))) return 'encoding'
  if (stream.contents.length < MIN_IMAGE_BYTES) return 'small'
  const filters = filterNames(dict)
  if (!filters || !filters.length) return 'encoding'
  const isJpx = filters.length === 1 && filters[0] === 'JPXDecode'
  const csObj = dict.lookup(N('ColorSpace'))
  // JPEG 2000 may carry its own colour space (no /ColorSpace); otherwise it must be grey or RGB.
  const comp = isJpx && !csObj ? { n: 0 as const, keepColorSpace: false } : components(ctx, dict)
  if (!comp) return 'colourSpace'
  // Decode arrays and non-8-bit samples don't survive lossy re-encoding faithfully.
  if (dict.lookup(N('Decode')) || (!isJpx && num(dict, 'BitsPerComponent') !== 8)) return 'encoding'
  const width = num(dict, 'Width')
  const height = num(dict, 'Height')
  if (!width || !height || width * height > 100_000_000) return 'encoding'
  const isJpeg = filters[filters.length - 1] === 'DCTDecode' && filters.slice(0, -1).every((f) => TRANSPORT_FILTERS.has(f))
  const isLossless = !isJpeg && !isJpx && filters.every((f) => TRANSPORT_FILTERS.has(f))
  if (!isJpeg && !isLossless && !isJpx) return 'encoding' // JBIG2, CCITT…
  if (isJpx && !codec.decodeJpx) return 'encoding'
  if (isLossless && !cfg.convertLossless) return 'keptLossless'

  // Target size: no more pixels than the level's resolution at the largest size the image is drawn
  // (and never more than the level's pixel limit). Images drawn nowhere we can see keep the pixel limit.
  let maxDim = Math.min(cfg.maxDim, Math.max(width, height))
  if (placement && Number.isFinite(cfg.dpi) && placement.w > 0 && placement.h > 0) {
    const k = Math.max((placement.w / 72) * cfg.dpi / width, (placement.h / 72) * cfg.dpi / height)
    // Only worth resizing when it drops at least a fifth of the pixels per side.
    if (k < 0.8) maxDim = Math.min(maxDim, Math.max(16, Math.round(Math.max(width, height) * k)))
  }

  let encoded: EncodedImage | null = null
  try {
    if (isJpeg) {
      const jpeg = filters.length === 1 ? stream.contents : stripTransportFilters(stream, filters.slice(0, -1))
      encoded = await codec.recompressJpeg(jpeg, maxDim, cfg.quality)
      if (!encoded) return 'colourSpace' // e.g. a CMYK/YCCK JPEG declared as RGB
    } else if (isJpx) {
      const img = await codec.decodeJpx!(stream.contents, comp.n === 0 ? undefined : comp.n)
      if (!img) return 'colourSpace' // CMYK, alpha or high bit depth inside the codestream
      encoded = await codec.encodeRaw(img.pixels, img.width, img.height, img.comps, Math.min(maxDim, Math.max(img.width, img.height)), cfg.quality)
    } else {
      const raw = decodeLosslessImage(stream, filters, width, height, comp.n as 1 | 3)
      if (!raw) return 'encoding'
      encoded = await codec.encodeRaw(raw, width, height, comp.n as 1 | 3, maxDim, cfg.quality)
    }
  } catch {
    return 'decodeFailed' // undecodable image: leave it exactly as it was
  }
  if (!encoded || encoded.bytes.length >= stream.contents.length * MIN_GAIN) return 'noGain'

  dict.set(N('Filter'), N('DCTDecode'))
  dict.delete(N('DecodeParms'))
  dict.set(N('Width'), PDFNumber.of(encoded.width))
  dict.set(N('Height'), PDFNumber.of(encoded.height))
  dict.set(N('BitsPerComponent'), PDFNumber.of(8))
  if (!comp.keepColorSpace) dict.set(N('ColorSpace'), N('DeviceRGB'))
  ctx.assign(ref, PDFRawStream.of(dict, encoded.bytes))
  return 'ok'
}

/**
 * Black-and-white (1-bit, one component) images, typically scanned pages: stored as CCITT Group 4,
 * which keeps every pixel, and reduced to the level's black-and-white resolution at the size they're
 * drawn. Returns null for images that aren't 1-bit, so the caller handles them as usual.
 */
function recompressBilevel(ctx: PDFContext, ref: PDFRef, stream: PDFRawStream, cfg: (typeof LEVELS)[CompressionLevel], placement?: Placement): 'ok' | SkipReason | null {
  const dict = stream.dict
  const mask = dict.lookup(N('ImageMask'))
  const isMask = mask instanceof PDFBool && mask.asBoolean()
  if (!isMask && num(dict, 'BitsPerComponent') !== 1) return null
  // One component per pixel; for resizing we also need to know which sample value is the ink.
  let ink: 0 | 1 | null = null
  const decode = dict.lookup(N('Decode'))
  const flipped = decode instanceof PDFArray && decode.size() === 2 && (decode.lookup(0) as PDFNumber | undefined)?.asNumber?.() === 1
  if (decode && !(decode instanceof PDFArray && decode.size() === 2)) return 'encoding'
  if (isMask) ink = flipped ? 1 : 0 // samples of 0 paint, unless /Decode [1 0]
  else {
    const cs = dict.lookup(N('ColorSpace'))
    const csName = cs instanceof PDFName ? cs.decodeText() : cs instanceof PDFArray && cs.lookup(0) instanceof PDFName ? (cs.lookup(0) as PDFName).decodeText() : null
    if (csName === 'DeviceGray' || csName === 'CalGray') ink = flipped ? 1 : 0
    else if (csName === 'ICCBased') {
      const icc = cs instanceof PDFArray ? ctx.lookup(cs.get(1)) : undefined
      if (!(icc instanceof PDFStream) || num(icc.dict, 'N') !== 1) return null
      ink = flipped ? 1 : 0
    } else if (csName === 'Indexed' || csName === 'Separation') ink = null // exact re-encoding only
    else return null // a 1-bit image with several components: not black-and-white
  }
  const filters = filterNames(dict)
  if (!filters) return 'encoding'
  if (filters.length === 1 && (filters[0] === 'CCITTFaxDecode' || filters[0] === 'JBIG2Decode')) return 'noGain' // already a black-and-white codec
  if (!filters.every((f) => TRANSPORT_FILTERS.has(f))) return 'encoding'
  if (stream.contents.length < MIN_IMAGE_BYTES) return 'small'
  const width = num(dict, 'Width')
  const height = num(dict, 'Height')
  if (!width || !height || width * height > 400_000_000) return 'encoding'

  let data: Uint8Array | null
  try {
    data = decodeBilevel(stream, filters, width, height)
  } catch {
    return 'decodeFailed'
  }
  if (!data) return 'encoding'

  let w = width
  let h = height
  if (ink !== null && placement && Number.isFinite(cfg.bilevelDpi) && placement.w > 0 && placement.h > 0) {
    const k = Math.max((placement.w / 72) * cfg.bilevelDpi / width, (placement.h / 72) * cfg.bilevelDpi / height)
    if (k < 0.8) {
      w = Math.max(16, Math.round(width * k))
      h = Math.max(16, Math.round(height * k))
      data = downsampleBilevel(data, width, height, w, h, ink)
    }
  }
  const g4 = encodeG4(data, w, h)
  if (g4.length >= stream.contents.length * MIN_GAIN) return 'noGain'
  dict.set(N('Filter'), N('CCITTFaxDecode'))
  dict.set(N('DecodeParms'), ctx.obj({ K: -1, Columns: w, Rows: h }))
  dict.set(N('Width'), PDFNumber.of(w))
  dict.set(N('Height'), PDFNumber.of(h))
  ctx.assign(ref, PDFRawStream.of(dict, g4))
  return 'ok'
}

/** Packed 1-bit rows (each padded to a byte) from a transport-filtered stream, undoing PNG predictors. */
function decodeBilevel(stream: PDFRawStream, filters: string[], width: number, height: number): Uint8Array | null {
  const rowBytes = (width + 7) >> 3
  const rawParms = stream.dict.lookup(N('DecodeParms'))
  let parms: PDFObject | undefined = rawParms
  if (rawParms instanceof PDFArray) {
    const idx = filters.findIndex((f) => f === 'FlateDecode' || f === 'LZWDecode')
    parms = idx >= 0 ? rawParms.lookup(idx) : undefined
    if (parms === PDFNull) parms = undefined
  }
  let predictor = 1
  if (parms instanceof PDFDict) {
    predictor = num(parms, 'Predictor') ?? 1
    if (predictor >= 10 && ((num(parms, 'Colors') ?? 1) !== 1 || (num(parms, 'BitsPerComponent') ?? 8) !== 1 || (num(parms, 'Columns') ?? 1) !== width)) return null
  } else if (parms) return null
  if (predictor !== 1 && predictor < 10) return null
  const decoded = filters.length ? decodePDFRawStream(stream).decode() : stream.contents
  if (predictor === 1) return decoded.length >= rowBytes * height ? decoded.subarray(0, rowBytes * height) : null
  return undoPngPredictor(decoded, rowBytes, height, 1)
}

/** Encodings that wrap a JPEG without changing it (e.g. ReportLab's [/ASCII85Decode /DCTDecode]). */
const TRANSPORT_FILTERS = new Set(['ASCII85Decode', 'ASCIIHexDecode', 'FlateDecode', 'LZWDecode', 'RunLengthDecode'])

function stripTransportFilters(stream: PDFRawStream, filters: string[]): Uint8Array {
  const dict = PDFDict.withContext(stream.dict.context)
  dict.set(N('Filter'), filters.length === 1 ? N(filters[0]) : stream.dict.context.obj(filters.map((f) => N(f))))
  return decodePDFRawStream(PDFRawStream.of(dict, stream.contents)).decode()
}

/**
 * Decode a losslessly-compressed 8-bit image (any chain of Flate/LZW/ASCII85/ASCIIHex/RunLength),
 * undoing PNG predictors (10–15). Returns null for unsupported encodings.
 */
export function decodeLosslessImage(stream: PDFRawStream, filters: string[], width: number, height: number, comps: number): Uint8Array | null {
  const rawParms = stream.dict.lookup(N('DecodeParms'))
  // With a filter chain, DecodeParms is an array aligned with Filter; predictors live on Flate/LZW.
  let parms: PDFObject | undefined = rawParms
  if (rawParms instanceof PDFArray) {
    const idx = filters.findIndex((f) => f === 'FlateDecode' || f === 'LZWDecode')
    parms = idx >= 0 ? rawParms.lookup(idx) : undefined
    if (parms === PDFNull) parms = undefined
  }
  let predictor = 1
  if (parms instanceof PDFDict) {
    predictor = num(parms, 'Predictor') ?? 1
    const colors = num(parms, 'Colors') ?? 1
    const bpc = num(parms, 'BitsPerComponent') ?? 8
    const cols = num(parms, 'Columns') ?? 1
    if (predictor >= 10 && (colors !== comps || bpc !== 8 || cols !== width)) return null
  } else if (parms) {
    return null
  }
  if (predictor !== 1 && predictor < 10) return null // TIFF predictor: not worth supporting
  const decoded = decodePDFRawStream(stream).decode()
  const rowLen = width * comps
  if (predictor === 1) return decoded.length >= rowLen * height ? decoded.subarray(0, rowLen * height) : null
  return undoPngPredictor(decoded, rowLen, height, comps)
}

export function undoPngPredictor(data: Uint8Array, rowLen: number, height: number, bpp: number): Uint8Array | null {
  if (data.length < (rowLen + 1) * height) return null
  const out = new Uint8Array(rowLen * height)
  for (let y = 0; y < height; y++) {
    const type = data[y * (rowLen + 1)]
    const src = y * (rowLen + 1) + 1
    const dst = y * rowLen
    const prev = dst - rowLen
    for (let x = 0; x < rowLen; x++) {
      const raw = data[src + x]
      const a = x >= bpp ? out[dst + x - bpp] : 0
      const b = y > 0 ? out[prev + x] : 0
      const c = y > 0 && x >= bpp ? out[prev + x - bpp] : 0
      let v: number
      switch (type) {
        case 0: v = raw; break
        case 1: v = raw + a; break
        case 2: v = raw + b; break
        case 3: v = raw + ((a + b) >> 1); break
        case 4: {
          const p = a + b - c
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
          v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)
          break
        }
        default: return null
      }
      out[dst + x] = v & 0xff
    }
  }
  return out
}
