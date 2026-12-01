// Patches PDF.js's text extraction so Arabic (and Hebrew) ligatures come out in the right order.
// Run automatically after `npm install` / `npm ci` (package.json "postinstall").
//
// The bug: a ligature glyph (e.g. lam + meem, lam + alef) maps to several characters in the font's
// ToUnicode table, in logical order ("لم"). PDF.js collects glyphs in drawing order and then reverses
// each right-to-left run character by character, which also reverses the characters inside the ligature:
// "المجال" comes out as "املجال". Older PDF.js versions corrected for this (reverseIfRtl); 6.x doesn't.
// The patch pre-reverses a multi-character right-to-left glyph so the run reversal restores it.
//
// If PDF.js changes this code, the script fails loudly instead of leaving the bug in silently: update
// the patterns below and re-run the Arabic extraction unit test (tests/unit/pdfjsRtlPatch.test.ts).
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'node_modules', 'pdfjs-dist')
const MARK = '/*fp-rtl-ligature*/'
const fix = (v) => `${MARK}(${v}.length>1&&/^[\\u0590-\\u08FF\\uFB1D-\\uFDFF\\uFE70-\\uFEFF]/.test(${v})?[...${v}].reverse().join(""):${v})`

const files = ['build/pdf.worker.mjs', 'build/pdf.worker.min.mjs', 'legacy/build/pdf.worker.mjs', 'legacy/build/pdf.worker.min.mjs']
// Readable build: `textChunk.str.push(glyphUnicode);` right after the saveLastChar(" ") block.
const readable = /(?<head>if \(saveLastChar\((?<v>\w+)\)\) \{\s*(?<c>\w+)\.str\.push\(" "\);\s*\w+\?\.addExtraChar\(" "\);\s*\}\s*if \(!\w+\) \{\s*\k<c>\.str\.push\()\k<v>(?<tail>\);)/
// Minified build: `if(saveLastChar(d)){u.str.push(" ");m?.addExtraChar(" ")}m||u.str.push(d);`
const minified = /(?<head>if\(saveLastChar\((?<v>\w+)\)\)\{(?<c>\w+)\.str\.push\(" "\);(?<i>\w+)\?\.addExtraChar\(" "\)\}\k<i>\|\|\k<c>\.str\.push\()\k<v>(?<tail>\);)/

if (!existsSync(dist)) {
  console.log('patch-pdfjs: pdfjs-dist not installed, nothing to patch')
  process.exit(0)
}
let failed = false
for (const f of files) {
  const path = join(dist, f)
  if (!existsSync(path)) continue
  const src = readFileSync(path, 'utf8')
  if (src.includes(MARK)) { console.log(`patch-pdfjs: ${f} already patched`); continue }
  const re = f.endsWith('.min.mjs') ? minified : readable
  const matches = src.match(new RegExp(re.source, 'g')) ?? []
  if (matches.length !== 1) {
    console.error(`patch-pdfjs: expected exactly 1 match in ${f}, found ${matches.length}. PDF.js changed: update scripts/patch-pdfjs.mjs.`)
    failed = true
    continue
  }
  writeFileSync(path, src.replace(re, (...args) => {
    const g = args.at(-1)
    return `${g.head}${fix(g.v)}${g.tail}`
  }))
  console.log(`patch-pdfjs: patched ${f}`)
}
process.exit(failed ? 1 : 0)
