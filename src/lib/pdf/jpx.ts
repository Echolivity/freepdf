/**
 * JPEG 2000 (JPXDecode) decoding for compression, using PDF.js's standalone OpenJPEG decoder
 * (pdfjs-dist/image_decoders + wasm/openjpeg.wasm, the same module PDF.js uses to render such images).
 * Browsers can't decode JPEG 2000 themselves. Loaded only when a file contains a JPX image.
 */
export interface DecodedImage { pixels: Uint8Array; width: number; height: number; comps: 1 | 3 }

type Loader = { wasmUrl: string } | { wasmBytes: () => Promise<Uint8Array> }
let configured: Loader | null = null
let ready: Promise<typeof import('pdfjs-dist/image_decoders/pdf.image_decoders.mjs')> | null = null

/** Where the OpenJPEG module comes from: a same-origin URL in the browser, bytes in tests. */
export function configureJpx(loader: Loader) {
  configured = loader
  ready = null
}

async function decoder() {
  if (!configured) throw new Error('JPEG 2000 decoder not configured')
  const loader = configured
  ready ??= import('pdfjs-dist/image_decoders/pdf.image_decoders.mjs').then((m) => {
    if ('wasmUrl' in loader) m.JpxImage.setOptions({ useWasm: true, useWorkerFetch: true, wasmUrl: loader.wasmUrl })
    else m.JpxImage.setOptions({ useWasm: true, useWorkerFetch: false, wasmUrl: '', getHandler: () => ({ sendWithPromise: () => loader.wasmBytes() }) })
    return m
  })
  return ready
}

/**
 * Decode to 8-bit grey or RGB. `comps` asks for that many components (from the PDF's colour space);
 * without it, the codestream's own count is used when it is 1 or 3. Returns null for anything else
 * (CMYK, alpha in the codestream, more than 8 bits).
 */
export async function decodeJpx(bytes: Uint8Array, comps?: 1 | 3): Promise<DecodedImage | null> {
  const { JpxImage } = await decoder()
  const props = JpxImage.parseImageProperties(bytes) as { width: number; height: number; bitsPerComponent: number; componentsCount: number }
  if (props.bitsPerComponent !== 8) return null
  const n = comps ?? (props.componentsCount === 1 || props.componentsCount === 3 ? props.componentsCount : null)
  if (!n || (comps && props.componentsCount !== comps)) return null
  const pixels = (await JpxImage.instance.decode(bytes, { numComponents: n })) as Uint8Array | null
  if (!pixels || pixels.length !== props.width * props.height * n) return null
  return { pixels, width: props.width, height: props.height, comps: n as 1 | 3 }
}
