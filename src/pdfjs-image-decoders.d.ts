// Minimal types for PDF.js's standalone image decoders (only what src/lib/pdf/jpx.ts uses).
declare module 'pdfjs-dist/image_decoders/pdf.image_decoders.mjs' {
  export const JpxImage: {
    setOptions(o: { useWasm: boolean; useWorkerFetch: boolean; wasmUrl: string; getHandler?: () => { sendWithPromise: (...a: unknown[]) => Promise<Uint8Array> } }): void
    parseImageProperties(bytes: Uint8Array): { width: number; height: number; bitsPerComponent: number; componentsCount: number }
    readonly instance: { decode(bytes: Uint8Array, o?: { numComponents?: number }): Promise<Uint8Array | null> }
  }
}
