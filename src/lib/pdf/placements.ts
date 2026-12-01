/**
 * How large each image is actually drawn on the page, in points, so compression can size images by
 * their effective resolution (a 3000-pixel photo drawn 2.5 inches wide is 1200 dpi: far more than any
 * screen or printer needs) instead of by pixel count alone.
 *
 * A small content-stream reader: it follows q/Q/cm and Do through page contents and nested form
 * XObjects (with their /Matrix), and records the largest drawn size of every image XObject. Strings,
 * inline images and comments are skipped. Images drawn only elsewhere (annotations, patterns) aren't
 * found; callers treat those as unknown.
 */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib'

export interface Placement { w: number; h: number }
type M = [number, number, number, number, number, number]

const N = (s: string) => PDFName.of(s)
const mul = (a: M, b: M): M => [
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
]

const WS = new Set([0, 9, 10, 12, 13, 32])
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25])

/** Call `onOp(operator, operands)` for each operator; operands are numbers or names (as strings with '/'). */
export function scanContent(data: Uint8Array, onOp: (op: string, args: (number | string)[]) => void): void {
  const n = data.length
  let i = 0
  let args: (number | string)[] = []
  while (i < n) {
    const c = data[i]
    if (WS.has(c)) { i++; continue }
    if (c === 0x25) { while (i < n && data[i] !== 10 && data[i] !== 13) i++; continue } // % comment
    if (c === 0x28) { // (string)
      let depth = 1
      i++
      while (i < n && depth) {
        const d = data[i]
        if (d === 0x5c) i += 2
        else { if (d === 0x28) depth++; else if (d === 0x29) depth--; i++ }
      }
      args.push('')
      continue
    }
    if (c === 0x3c) { // <hex> or <<
      if (data[i + 1] === 0x3c) { i += 2; continue }
      while (i < n && data[i] !== 0x3e) i++
      i++
      args.push('')
      continue
    }
    if (c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d) { i++; continue }
    if (c === 0x2f) { // /Name
      let j = i + 1
      while (j < n && !WS.has(data[j]) && !DELIM.has(data[j])) j++
      let name = ''
      for (let k = i + 1; k < j; k++) {
        if (data[k] === 0x23 && k + 2 < j) { name += String.fromCharCode(parseInt(String.fromCharCode(data[k + 1], data[k + 2]), 16)); k += 2 }
        else name += String.fromCharCode(data[k])
      }
      args.push('/' + name)
      i = j
      continue
    }
    // Number or operator.
    let j = i
    while (j < n && !WS.has(data[j]) && !DELIM.has(data[j])) j++
    if (j === i) { i++; continue }
    let tok = ''
    for (let k = i; k < j; k++) tok += String.fromCharCode(data[k])
    i = j
    const num = Number(tok)
    if (tok !== '' && !Number.isNaN(num) && /^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) { args.push(num); continue }
    if (tok === 'true' || tok === 'false' || tok === 'null') { args.push(''); continue }
    if (tok === 'BI') {
      // Inline image: skip to the whitespace-delimited EI after ID.
      while (i < n - 1 && !(data[i] === 0x49 && data[i + 1] === 0x44 && WS.has(data[i + 2] ?? 32) && WS.has(data[i - 1]))) i++
      i += 3
      while (i < n - 2 && !(WS.has(data[i - 1]) && data[i] === 0x45 && data[i + 1] === 0x49 && (i + 2 >= n || WS.has(data[i + 2]) || DELIM.has(data[i + 2])))) i++
      i += 2
      args = []
      continue
    }
    onOp(tok, args)
    args = []
  }
}

/**
 * A page's content, decoded. A content array is one stream split at arbitrary token boundaries
 * (even between operands and their operator), so the parts are joined with whitespace and read as one.
 */
function contentBytes(ctx: PDFContext, contents: PDFObject | undefined): Uint8Array[] {
  const list = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : []
  const parts: Uint8Array[] = []
  for (const r of list) {
    const s = r instanceof PDFRef ? ctx.lookup(r) : r
    if (s instanceof PDFRawStream) {
      try { parts.push(decodePDFRawStream(s).decode()) } catch { /* undecodable: skip */ }
    }
  }
  if (parts.length < 2) return parts
  const joined = new Uint8Array(parts.reduce((n, p) => n + p.length + 1, 0))
  let at = 0
  for (const p of parts) { joined.set(p, at); joined[at + p.length] = 10; at += p.length + 1 }
  return [joined]
}

const numArr = (o: PDFObject | undefined): M | null => {
  if (!(o instanceof PDFArray) || o.size() !== 6) return null
  const v = o.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : NaN))
  return v.every(Number.isFinite) ? (v as M) : null
}

/**
 * Largest drawn size (points) of each image XObject, keyed by its reference ("12 0 R").
 * Bounded work: at most `budget` form XObject visits and 16 levels of nesting.
 */
export function imagePlacements(doc: PDFDocument, budget = 5000): Map<string, Placement> {
  const ctx = doc.context
  const out = new Map<string, Placement>()
  let visits = 0
  const record = (ref: PDFRef, m: M) => {
    const w = Math.hypot(m[0], m[1])
    const h = Math.hypot(m[2], m[3])
    const key = ref.toString()
    const prev = out.get(key)
    if (!prev || w * h > prev.w * prev.h) out.set(key, { w: Math.max(w, prev?.w ?? 0), h: Math.max(h, prev?.h ?? 0) })
  }
  const walk = (streams: Uint8Array[], resources: PDFDict | undefined, base: M, depth: number) => {
    if (depth > 16) return
    const xobjects = resources?.lookupMaybe(N('XObject'), PDFDict)
    let ctm: M = base
    const stack: M[] = []
    for (const data of streams) {
      scanContent(data, (op, args) => {
        if (op === 'q') stack.push(ctm)
        else if (op === 'Q') ctm = stack.pop() ?? base
        else if (op === 'cm' && args.length >= 6) {
          const m = args.slice(-6)
          if (m.every((x) => typeof x === 'number')) ctm = mul(m as M, ctm)
        } else if (op === 'Do' && xobjects && typeof args.at(-1) === 'string') {
          const name = (args.at(-1) as string).slice(1)
          const ref = xobjects.get(N(name))
          if (!(ref instanceof PDFRef)) return
          const xo = ctx.lookup(ref)
          if (!(xo instanceof PDFRawStream)) return
          const sub = xo.dict.get(N('Subtype'))
          if (sub === N('Image')) record(ref, ctm)
          else if (sub === N('Form') && visits++ < budget) {
            const fm = numArr(xo.dict.lookup(N('Matrix'))) ?? [1, 0, 0, 1, 0, 0]
            const res = xo.dict.lookupMaybe(N('Resources'), PDFDict) ?? resources
            walk(contentBytes(ctx, xo), res, mul(fm, ctm), depth + 1)
          }
        }
      })
    }
  }
  for (const page of doc.getPages()) {
    const node = page.node
    walk(contentBytes(ctx, node.get(N('Contents'))), node.Resources(), [1, 0, 0, 1, 0, 0], 0)
  }
  return out
}
