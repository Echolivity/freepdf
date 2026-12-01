/**
 * Tables rebuilt from what is drawn on the page: filled cell backgrounds (forms with coloured cells
 * and white gaps between them), stroked cell borders, and ruling lines. Text-only detection
 * (`findTables`) misses these when labels wrap, cells are empty or columns don't line up as text.
 *
 * The edges of every cell-sized rectangle and every ruling line are clustered into column and row
 * boundaries; grid squares with no drawn edge between them are merged into one cell (merged cells),
 * and each piece of text goes into the cell it sits in. Cell background colours are kept.
 */
import type { Span } from './pdfExport'
import { isRtlText } from './pdfText'

type Ops = Record<string, number>
interface OpPage {
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>
  getViewport(o: { scale: number }): { transform: number[]; width: number; height: number }
}

/** A rectangle in viewport space (points, top-left origin). */
export interface Rect { x: number; y: number; w: number; h: number }
interface FilledRect extends Rect { fill: string | null; order: number }
/** An axis-aligned edge: vertical (x fixed, a..b in y) or horizontal (y fixed, a..b in x). */
interface Edge { vertical: boolean; at: number; a: number; b: number }

export interface Shapes { rects: FilledRect[]; edges: Edge[] }

const mul = (m1: number[], m2: number[]) => {
  const [a1, b1, c1, d1, e1, f1] = m1
  const [a2, b2, c2, d2, e2, f2] = m2
  return [a1 * a2 + c1 * b2, b1 * a2 + d1 * b2, a1 * c2 + c1 * d2, b1 * c2 + d1 * d2, a1 * e2 + c1 * f2 + e1, b1 * e2 + d1 * f2 + f1]
}

// PDF.js path data (DrawOPS): moveTo 0, lineTo 1, curveTo 2, quadraticCurveTo 3, closePath 4.
const MOVE = 0, LINE = 1, CURVE = 2, QUAD = 3, CLOSE = 4

/** Straight-line subpaths of a PDF.js path buffer, as point lists (curves end a subpath's usefulness). */
function subpaths(data: ArrayLike<number>): { pts: [number, number][]; curved: boolean }[] {
  const out: { pts: [number, number][]; curved: boolean }[] = []
  let cur: { pts: [number, number][]; curved: boolean } | null = null
  for (let i = 0; i < data.length;) {
    const op = data[i]
    if (op === MOVE) { cur = { pts: [[data[i + 1], data[i + 2]]], curved: false }; out.push(cur); i += 3 }
    else if (op === LINE) { cur?.pts.push([data[i + 1], data[i + 2]]); i += 3 }
    else if (op === CURVE) { if (cur) { cur.curved = true; cur.pts.push([data[i + 5], data[i + 6]]) } i += 7 }
    else if (op === QUAD) { if (cur) { cur.curved = true; cur.pts.push([data[i + 3], data[i + 4]]) } i += 5 }
    else if (op === CLOSE) { if (cur && cur.pts.length) cur.pts.push(cur.pts[0]); i += 1 }
    else break // unknown op: stop rather than misread
  }
  return out
}

/** Filled rectangles and straight edges drawn on a page, in viewport space at scale 1. */
export async function drawnShapes(page: OpPage, OPS: Ops): Promise<Shapes> {
  const vp = page.getViewport({ scale: 1 })
  const { fnArray, argsArray } = await page.getOperatorList()
  const rects: FilledRect[] = []
  const edges: Edge[] = []
  let ctm = [1, 0, 0, 1, 0, 0]
  let fill: string | null = '#000000'
  const stack: { ctm: number[]; fill: string | null }[] = []
  const fills = new Set([OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke])
  const strokes = new Set([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke])
  const pageArea = vp.width * vp.height
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i]
    const args = argsArray[i] ?? []
    if (fn === OPS.save) stack.push({ ctm, fill })
    else if (fn === OPS.restore) { const s = stack.pop(); if (s) { ctm = s.ctm; fill = s.fill } }
    else if (fn === OPS.transform) ctm = mul(ctm, args as number[])
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push({ ctm, fill })
      const m = args[0] as number[] | null
      if (Array.isArray(m) && m.length === 6) ctm = mul(ctm, m)
    } else if (fn === OPS.paintFormXObjectEnd) { const s = stack.pop(); if (s) { ctm = s.ctm; fill = s.fill } }
    else if (fn === OPS.setFillRGBColor) fill = typeof args[0] === 'string' ? (args[0] as string) : null
    else if (fn === OPS.setFillColorN || fn === OPS.shadingFill) fill = null // patterns, gradients
    else if (fn === OPS.constructPath) {
      const paint = args[0] as number
      const data = (args[1] as (ArrayLike<number> | null)[] | undefined)?.[0]
      if (!data || (!fills.has(paint) && !strokes.has(paint))) continue // clip paths end with endPath
      const m = mul(vp.transform, ctm)
      const tx = ([x, y]: [number, number]): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
      for (const sp of subpaths(data)) {
        if (sp.curved || sp.pts.length < 2) continue
        const pts = sp.pts.map(tx)
        // Every segment axis-aligned?
        const straight = pts.every((p, k) => k === 0 || Math.abs(p[0] - pts[k - 1][0]) < 0.5 || Math.abs(p[1] - pts[k - 1][1]) < 0.5)
        if (!straight) continue
        const xs = pts.map((p) => p[0])
        const ys = pts.map((p) => p[1])
        const r = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) }
        if (r.w * r.h > pageArea * 0.6) continue // a page background, not a cell
        if (fills.has(paint) && pts.length >= 4) {
          if (r.w < 2.5 || r.h < 2.5) {
            // A thin filled bar is a ruling line (Word draws cell borders this way).
            if (r.w >= r.h) edges.push({ vertical: false, at: r.y + r.h / 2, a: r.x, b: r.x + r.w })
            else edges.push({ vertical: true, at: r.x + r.w / 2, a: r.y, b: r.y + r.h })
          } else {
            rects.push({ ...r, fill, order: rects.length })
            edges.push({ vertical: true, at: r.x, a: r.y, b: r.y + r.h }, { vertical: true, at: r.x + r.w, a: r.y, b: r.y + r.h })
            edges.push({ vertical: false, at: r.y, a: r.x, b: r.x + r.w }, { vertical: false, at: r.y + r.h, a: r.x, b: r.x + r.w })
          }
        }
        if (strokes.has(paint)) {
          for (let k = 1; k < pts.length; k++) {
            const [x0, y0] = pts[k - 1]
            const [x1, y1] = pts[k]
            if (Math.abs(x0 - x1) < 0.5 && Math.abs(y0 - y1) >= 2) edges.push({ vertical: true, at: (x0 + x1) / 2, a: Math.min(y0, y1), b: Math.max(y0, y1) })
            else if (Math.abs(y0 - y1) < 0.5 && Math.abs(x0 - x1) >= 2) edges.push({ vertical: false, at: (y0 + y1) / 2, a: Math.min(x0, x1), b: Math.max(x0, x1) })
          }
        }
      }
    }
  }
  return { rects, edges }
}

/** A PDF font name as a font family and weight: "AAAAAD+SakkalMajalla-Bold" → Sakkal Majalla, bold. */
export function pdfFontFamily(name: string | undefined): { family: string; bold: boolean } | null {
  if (!name) return null
  const plain = name.replace(/^\/?[A-Z]{6}\+/, '')
  const [base, ...style] = plain.split(/[-,]/)
  const family = base.replace(/(PSMT|PS|MT)$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').trim()
  if (!family || /^g_d\d/.test(family)) return null
  return { family, bold: /bold|black|heavy/i.test(style.join(' ') + ' ' + base.replace(family.replace(/ /g, ''), '')) }
}

/** Resolves PDF.js's internal font names (span.font) to families. */
export type FontOf = (loadedName: string | undefined) => { family: string; bold: boolean } | null

export interface GridCell {
  /** First column and row (left to right, top to bottom, in page order) and how many each spans. */
  col: number
  row: number
  colSpan: number
  rowSpan: number
  lines: string[]
  /** Background colour as RRGGBB, or null. */
  fill: string | null
  size: number
  rtl: boolean
  align: 'start' | 'center' | 'end'
  /** The cell's main font and weight, when known. */
  font: string | null
  bold: boolean
}
export interface DrawnTable extends Rect {
  /** Column widths and row heights in points, left to right and top to bottom. */
  cols: number[]
  rows: number[]
  cells: GridCell[]
  rtl: boolean
  /** Spans placed in the table (so the caller can leave them out of the running text). */
  spans: Set<Span>
}

const TOL = 4.5

/** Cluster sorted values that lie within TOL of each other; returns the cluster means. */
function cluster(values: number[]): number[] {
  const v = [...values].sort((a, b) => a - b)
  const out: number[][] = []
  for (const x of v) {
    const last = out.at(-1)
    if (last && x - last.at(-1)! <= TOL) last.push(x)
    else out.push([x])
  }
  return out.map((c) => c.reduce((s, x) => s + x, 0) / c.length)
}

const near = (a: Rect, b: Rect, pad: number) => a.x - pad <= b.x + b.w && b.x - pad <= a.x + a.w && a.y - pad <= b.y + b.h && b.y - pad <= a.y + a.h
const edgeRect = (e: Edge): Rect => (e.vertical ? { x: e.at, y: e.a, w: 0, h: e.b - e.a } : { x: e.a, y: e.at, w: e.b - e.a, h: 0 })

/** Text of a cell: spans grouped into lines by baseline, each line in reading order. */
function cellLines(spans: Span[]): { lines: string[]; size: number; rtl: boolean; x0: number; x1: number } {
  const sorted = [...spans].sort((a, b) => a.y - b.y)
  const groups: Span[][] = []
  for (const s of sorted) {
    const g = groups.at(-1)
    if (g && Math.abs(s.y - g[0].y) < Math.max(2, Math.min(s.size, g[0].size) * 0.5)) g.push(s)
    else groups.push([s])
  }
  const all = spans.map((s) => s.str).join(' ')
  const rtl = isRtlText(all)
  const lines = groups.map((g) => {
    // Duplicate drawings (fake bold) at the same place: keep one.
    const uniq = g.filter((s, i) => !g.slice(0, i).some((q) => q.str === s.str && Math.abs(q.x - s.x) < 1.5))
    const lineRtl = isRtlText(uniq.map((s) => s.str).join(''))
    const ordered = [...uniq].sort((a, b) => (lineRtl ? b.x - a.x : a.x - b.x))
    let text = ''
    let prev: Span | null = null
    for (const s of ordered) {
      if (prev) {
        const gap = lineRtl ? prev.x - (s.x + s.width) : s.x - (prev.x + prev.width)
        if (gap > Math.min(prev.size, s.size) * 0.18 && !/\s$/.test(text) && !/^\s/.test(s.str)) text += ' '
      }
      text += s.str
      prev = s
    }
    return text.replace(/\s+/g, ' ').trim()
  }).filter(Boolean)
  const sizes = spans.map((s) => s.size).sort((a, b) => a - b)
  return { lines, size: sizes.at(Math.floor(sizes.length / 2)) ?? 11, rtl, x0: Math.min(...spans.map((s) => s.x)), x1: Math.max(...spans.map((s) => s.x + s.width)) }
}

/**
 * Tables drawn on a page. A table needs at least two columns and two rows of grid, at least two
 * cells with text, and must not be one big cell. Text spans are the page's (viewport space).
 */
export function findDrawnTables(shapes: Shapes, spans: Span[], fontOf: FontOf = () => null): DrawnTable[] {
  // Group cell rectangles and edges that touch into candidate tables.
  const items: Rect[] = [...shapes.rects, ...shapes.edges.map(edgeRect)]
  // Pages of vector art (maps, charts) have thousands of shapes and no form grid worth the cost.
  if (items.length > 4000) return []
  const parent = items.map((_, i) => i)
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])))
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) if (near(items[i], items[j], 3) && find(i) !== find(j)) parent[find(i)] = find(j)
  }
  const groups = new Map<number, number[]>()
  items.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]))

  const nRects = shapes.rects.length
  const tables: DrawnTable[] = []
  for (const idx of groups.values()) {
    const edges = idx.map((i) => (i < nRects ? null : shapes.edges[i - nRects])).filter((e): e is Edge => !!e)
    const rects = idx.filter((i) => i < nRects).map((i) => shapes.rects[i])
    const xs = cluster(edges.filter((e) => e.vertical).map((e) => e.at))
    const ys = cluster(edges.filter((e) => !e.vertical).map((e) => e.at))
    if (xs.length < 3 || ys.length < 3) continue
    const box = { x: xs[0], y: ys[0], w: xs.at(-1)! - xs[0], h: ys.at(-1)! - ys[0] }
    if (box.w < 40 || box.h < 20) continue
    const nc = xs.length - 1
    const nr = ys.length - 1
    // Is there a drawn edge along a boundary at this point?
    const vEdgeAt = (x: number, y: number) => edges.some((e) => e.vertical && Math.abs(e.at - x) <= TOL && e.a - TOL <= y && y <= e.b + TOL)
    const hEdgeAt = (x: number, y: number) => edges.some((e) => !e.vertical && Math.abs(e.at - y) <= TOL && e.a - TOL <= x && x <= e.b + TOL)
    // Merge grid squares with no edge between them (union-find over squares).
    const sq = (c: number, r: number) => r * nc + c
    const up = Array.from({ length: nc * nr }, (_, i) => i)
    const f2 = (i: number): number => (up[i] === i ? i : (up[i] = f2(up[i])))
    for (let r = 0; r < nr; r++) {
      const ym = (ys[r] + ys[r + 1]) / 2
      for (let c = 0; c + 1 < nc; c++) if (!vEdgeAt(xs[c + 1], ym)) up[f2(sq(c + 1, r))] = f2(sq(c, r))
    }
    for (let c = 0; c < nc; c++) {
      const xm = (xs[c] + xs[c + 1]) / 2
      for (let r = 0; r + 1 < nr; r++) if (!hEdgeAt(xm, ys[r + 1])) up[f2(sq(c, r + 1))] = f2(sq(c, r))
    }
    // Each merged group becomes a cell; a group that isn't a rectangle is split back into squares.
    const byRoot = new Map<number, { c: number; r: number }[]>()
    for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) byRoot.set(f2(sq(c, r)), [...(byRoot.get(f2(sq(c, r))) ?? []), { c, r }])
    const cellBoxes: { col: number; row: number; colSpan: number; rowSpan: number }[] = []
    for (const members of byRoot.values()) {
      const c0 = Math.min(...members.map((m) => m.c)), c1 = Math.max(...members.map((m) => m.c))
      const r0 = Math.min(...members.map((m) => m.r)), r1 = Math.max(...members.map((m) => m.r))
      if (members.length === (c1 - c0 + 1) * (r1 - r0 + 1)) cellBoxes.push({ col: c0, row: r0, colSpan: c1 - c0 + 1, rowSpan: r1 - r0 + 1 })
      else for (const m of members) cellBoxes.push({ col: m.c, row: m.r, colSpan: 1, rowSpan: 1 })
    }
    if (cellBoxes.length < 2) continue

    // Text into cells: by the centre of each span.
    const inside = spans.filter((s) => Math.abs(s.angle) < 1 && s.str.trim())
    const cellOf = (s: Span) => {
      const cx = s.x + s.width / 2
      const cy = s.y - s.size * 0.35
      if (cx < box.x - 1 || cx > box.x + box.w + 1 || cy < box.y - 1 || cy > box.y + box.h + 1) return -1
      return cellBoxes.findIndex((b) => cx >= xs[b.col] - 1 && cx <= xs[b.col + b.colSpan] + 1 && cy >= ys[b.row] - 1 && cy <= ys[b.row + b.rowSpan] + 1)
    }
    const perCell: Span[][] = cellBoxes.map(() => [])
    const used = new Set<Span>()
    for (const s of inside) {
      const k = cellOf(s)
      if (k >= 0) { perCell[k].push(s); used.add(s) }
    }
    const withText = perCell.filter((p) => p.length).length
    if (withText < 2) continue

    const cells: GridCell[] = cellBoxes.map((b, k) => {
      const x0 = xs[b.col], x1 = xs[b.col + b.colSpan], y0 = ys[b.row], y1 = ys[b.row + b.rowSpan]
      // Background: the last-drawn filled rectangle under the cell's centre.
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2
      const under = rects.filter((r) => cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h).sort((a, b2) => b2.order - a.order).at(0)
      const hex = under?.fill && /^#[0-9a-f]{6}$/i.test(under.fill) ? under.fill.slice(1).toUpperCase() : null
      const fill = hex && hex !== 'FFFFFF' ? hex : null
      const t = perCell[k].length ? cellLines(perCell[k]) : null
      let align: GridCell['align'] = 'start'
      if (t) {
        const mid = (t.x0 + t.x1) / 2
        if (Math.abs(mid - cx) < (x1 - x0) * 0.12) align = 'center'
        else if (t.rtl ? mid < cx : mid > cx) align = 'end'
      }
      // Font: the one carrying most of the cell's characters.
      const weight = new Map<string, number>()
      for (const s of perCell[k]) if (s.font) weight.set(s.font, (weight.get(s.font) ?? 0) + s.str.length)
      const main = [...weight.entries()].sort((a, b2) => b2[1] - a[1]).at(0)?.[0]
      const f = fontOf(main)
      return { ...b, lines: t?.lines ?? [], fill, size: t?.size ?? 11, rtl: t?.rtl ?? false, align, font: f?.family ?? null, bold: f?.bold ?? false }
    })
    const texts = cells.flatMap((c) => c.lines).join(' ')
    tables.push({
      ...box,
      cols: xs.slice(1).map((x, i) => x - xs.at(i)!),
      rows: ys.slice(1).map((y, i) => y - ys.at(i)!),
      cells,
      rtl: isRtlText(texts),
      spans: used,
    })
  }
  return tables.sort((a, b) => a.y - b.y)
}
