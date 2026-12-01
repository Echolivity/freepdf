/**
 * Black-and-white (1-bit) images: CCITT Group 4 encoding and resolution reduction.
 *
 * Group 4 (ITU-T T.6, the fax standard; PDF's CCITTFaxDecode with K = -1) codes each row against the
 * row above, so scanned text pages typically shrink to a fraction of their Flate size with every pixel
 * kept exactly. Every PDF reader decodes it. Pure TypeScript: runs in the browser worker, nothing is
 * uploaded.
 *
 * Bit convention: PDF's default BlackIs1 = false, so a sample bit of 0 is coded as a "black" run and
 * 1 as "white". The decoder returns exactly the bits that went in, so /Decode, /ImageMask and the
 * colour space keep their meaning unchanged.
 */

// ── Code tables (T.4 tables 2 and 3, shared extended make-up codes) ──────────────────────────────

const WHITE_TERM = [
  '00110101', '000111', '0111', '1000', '1011', '1100', '1110', '1111', '10011', '10100', '00111', '01000',
  '001000', '000011', '110100', '110101', '101010', '101011', '0100111', '0001100', '0001000', '0010111',
  '0000011', '0000100', '0101000', '0101011', '0010011', '0100100', '0011000', '00000010', '00000011',
  '00011010', '00011011', '00010010', '00010011', '00010100', '00010101', '00010110', '00010111', '00101000',
  '00101001', '00101010', '00101011', '00101100', '00101101', '00000100', '00000101', '00001010', '00001011',
  '01010010', '01010011', '01010100', '01010101', '00100100', '00100101', '01011000', '01011001', '01011010',
  '01011011', '01001010', '01001011', '00110010', '00110011', '00110100',
]
const WHITE_MAKEUP = [ // 64, 128 … 1728
  '11011', '10010', '010111', '0110111', '00110110', '00110111', '01100100', '01100101', '01101000', '01100111',
  '011001100', '011001101', '011010010', '011010011', '011010100', '011010101', '011010110', '011010111',
  '011011000', '011011001', '011011010', '011011011', '010011000', '010011001', '010011010', '011000', '010011011',
]
const BLACK_TERM = [
  '0000110111', '010', '11', '10', '011', '0011', '0010', '00011', '000101', '000100', '0000100', '0000101',
  '0000111', '00000100', '00000111', '000011000', '0000010111', '0000011000', '0000001000', '00001100111',
  '00001101000', '00001101100', '00000110111', '00000101000', '00000010111', '00000011000', '000011001010',
  '000011001011', '000011001100', '000011001101', '000001101000', '000001101001', '000001101010', '000001101011',
  '000011010010', '000011010011', '000011010100', '000011010101', '000011010110', '000011010111', '000001101100',
  '000001101101', '000011011010', '000011011011', '000001010100', '000001010101', '000001010110', '000001010111',
  '000001100100', '000001100101', '000001010010', '000001010011', '000000100100', '000000110111', '000000111000',
  '000000100111', '000000101000', '000001011000', '000001011001', '000000101011', '000000101100', '000001011010',
  '000001100110', '000001100111',
]
const BLACK_MAKEUP = [ // 64, 128 … 1728
  '0000001111', '000011001000', '000011001001', '000001011011', '000000110011', '000000110100', '000000110101',
  '0000001101100', '0000001101101', '0000001001010', '0000001001011', '0000001001100', '0000001001101',
  '0000001110010', '0000001110011', '0000001110100', '0000001110101', '0000001110110', '0000001110111',
  '0000001010010', '0000001010011', '0000001010100', '0000001010101', '0000001011010', '0000001011011',
  '0000001100100', '0000001100101',
]
const EXT_MAKEUP = [ // 1792, 1856 … 2560, both colours
  '00000001000', '00000001100', '00000001101', '000000010010', '000000010011', '000000010100', '000000010101',
  '000000010110', '000000010111', '000000011100', '000000011101', '000000011110', '000000011111',
]
type Code = [bits: number, len: number]
const code = (s: string): Code => [parseInt(s, 2), s.length]
const T = { w: WHITE_TERM.map(code), b: BLACK_TERM.map(code), wm: WHITE_MAKEUP.map(code), bm: BLACK_MAKEUP.map(code), x: EXT_MAKEUP.map(code) }
const PASS = code('0001')
const HORIZ = code('001')
const VERT: Record<number, Code> = { [-3]: code('0000010'), [-2]: code('000010'), [-1]: code('010'), 0: code('1'), 1: code('011'), 2: code('000011'), 3: code('0000011') }
const EOL = code('000000000001')

class BitWriter {
  buf = new Uint8Array(1 << 16)
  pos = 0 // bytes written
  acc = 0
  n = 0 // bits in acc
  put([bits, len]: Code) {
    this.acc = (this.acc << len) | bits
    this.n += len
    while (this.n >= 8) {
      this.n -= 8
      this.byte((this.acc >>> this.n) & 0xff)
    }
    this.acc &= (1 << this.n) - 1
  }
  private byte(b: number) {
    if (this.pos === this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2)
      next.set(this.buf)
      this.buf = next
    }
    this.buf[this.pos++] = b
  }
  finish(): Uint8Array {
    if (this.n) this.byte((this.acc << (8 - this.n)) & 0xff)
    this.n = 0
    return this.buf.slice(0, this.pos)
  }
}

function putRun(w: BitWriter, run: number, black: boolean) {
  const term = black ? T.b : T.w
  const makeup = black ? T.bm : T.wm
  while (run >= 2560) { w.put(T.x[12]); run -= 2560 }
  if (run >= 1792) { w.put(T.x[(run >> 6) - 28]); run &= 63 }
  else if (run >= 64) { w.put(makeup[(run >> 6) - 1]); run &= 63 }
  w.put(term[run])
}

/**
 * Positions in a packed row where the colour changes, starting from an imaginary white (bit 1) pixel
 * before the row; followed by three `width` sentinels. Even indices start black (0) runs.
 */
function changes(data: Uint8Array, off: number, width: number, out: Int32Array): number {
  let k = 0
  let prev = 1
  for (let x = 0; x < width;) {
    const byte = data[off + (x >> 3)]
    // Whole bytes of the current colour can be skipped at once.
    if ((x & 7) === 0 && x + 8 <= width && byte === (prev ? 0xff : 0)) { x += 8; continue }
    const bit = (byte >> (7 - (x & 7))) & 1
    if (bit !== prev) { out[k++] = x; prev = bit }
    x++
  }
  out[k] = out[k + 1] = out[k + 2] = width
  return k
}

/**
 * Encode a 1-bit image (rows packed MSB-first, each padded to a whole byte) as CCITT Group 4.
 * Decode with /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns width /Rows height >>.
 */
export function encodeG4(data: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = (width + 7) >> 3
  if (data.length < rowBytes * height) throw new Error('Image data too short')
  const w = new BitWriter()
  let ref = new Int32Array(width + 3)
  let cur = new Int32Array(width + 3)
  ref[0] = ref[1] = ref[2] = width // all-white line above the first row
  for (let y = 0; y < height; y++) {
    changes(data, y * rowBytes, width, cur)
    let a0 = -1
    let black = false // colour of a0
    let ia = 0 // index into cur of the first change > a0
    let ib = 0 // index into ref of the first change > a0
    while (a0 < width) {
      while (cur[ia] <= a0 && cur[ia] < width) ia++
      const a1 = cur[ia]
      // b1: first change on the reference line right of a0 whose colour is opposite to a0's.
      // Changes at even indices turn black; so the opposite of black is an odd index, and vice versa.
      while (ref[ib] <= a0 && ref[ib] < width) ib++
      let jb = ib
      if ((jb & 1) !== (black ? 1 : 0)) jb++
      const b1 = ref[jb]
      const b2 = ref[jb + 1]
      if (b2 < a1) { // pass mode
        w.put(PASS)
        a0 = b2
      } else if (Math.abs(a1 - b1) <= 3) { // vertical mode
        w.put(VERT[a1 - b1])
        a0 = a1
        black = !black
      } else { // horizontal mode
        const a2 = cur[ia + 1]
        w.put(HORIZ)
        putRun(w, a1 - Math.max(a0, 0), black)
        putRun(w, a2 - a1, !black)
        a0 = a2
      }
    }
    const t = ref; ref = cur; cur = t
  }
  w.put(EOL)
  w.put(EOL)
  return w.finish()
}

/**
 * Reduce a 1-bit image to `outW` × `outH` by area coverage: an output pixel is ink when at least a
 * third of the source pixels under it are ink. The low threshold keeps thin lines and small text
 * strokes, which a 50% threshold would erase at large reductions.
 * `ink` is the sample value (0 or 1) that is dark on the page.
 */
export function downsampleBilevel(data: Uint8Array, width: number, height: number, outW: number, outH: number, ink: 0 | 1): Uint8Array {
  const rowBytes = (width + 7) >> 3
  const outRow = (outW + 7) >> 3
  const out = new Uint8Array(outRow * outH)
  // Paper colour everywhere to start.
  if (ink === 0) out.fill(0xff)
  const sx = width / outW
  const sy = height / outH
  const colInk = new Float64Array(outW)
  const x0 = new Int32Array(outW + 1)
  for (let x = 0; x <= outW; x++) x0[x] = Math.min(width, Math.round(x * sx))
  for (let oy = 0; oy < outH; oy++) {
    const yA = Math.min(height, Math.round(oy * sy))
    const yB = Math.max(yA + 1, Math.min(height, Math.round((oy + 1) * sy)))
    colInk.fill(0)
    for (let y = yA; y < yB; y++) {
      const off = y * rowBytes
      for (let ox = 0; ox < outW; ox++) {
        const xB = Math.max(x0[ox] + 1, x0[ox + 1])
        let c = 0
        for (let x = x0[ox]; x < xB && x < width; x++) {
          const bit = (data[off + (x >> 3)] >> (7 - (x & 7))) & 1
          if (bit === ink) c++
        }
        colInk[ox] += c
      }
    }
    const o = oy * outRow
    for (let ox = 0; ox < outW; ox++) {
      const area = (yB - yA) * Math.max(1, x0[ox + 1] - x0[ox])
      if (colInk[ox] * 3 >= area) {
        const m = 0x80 >> (ox & 7)
        if (ink === 1) out[o + (ox >> 3)] |= m
        else out[o + (ox >> 3)] &= ~m
      }
    }
  }
  // Clear padding bits past the last column (keeps duplicate detection and encoders deterministic).
  const pad = outW & 7
  if (pad) for (let y = 0; y < outH; y++) out[y * outRow + outRow - 1] &= (0xff00 >> pad) & 0xff
  return out
}
