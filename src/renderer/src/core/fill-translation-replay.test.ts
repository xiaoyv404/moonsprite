import { expect, it } from 'vitest'
import { createDocument, ensureLayerCoversCanvas, paletteColorIdForCanvas } from './document-model'
import { commitPixelEdit } from './history'
import { packColor } from './raster'
import { floodFill } from './tools-fill'
import { captureSelectionTransform } from './tools-selection-transform-source'
import { applySelectionTranslationCommit, applySelectionTranslationPreview, restoreSelectionTranslationPreview } from './tools-selection-transform-translation'

const width = 136, height = 70
const fixture = (format: 'rgba' | 'indexed') => {
  const doc = createDocument('tile boundary', width, height, format), layer = doc.layers[0]
  ensureLayerCoversCanvas(doc, layer)
  const words = new Uint32Array(layer.pixels.buffer, layer.pixels.byteOffset, width * height)
  const colors = [23, 67, 199].map(r => ({ r, g: 85, b: 11, a: 255 }))
  if (format === 'indexed') {
    doc.palette = colors.map((color, i) => ({ id: i + 1, name: String(i), color }))
    doc.paletteOrder = [1, 2, 3]
    doc.nextColorId = 4
  }
  const ids = colors.map(color => format === 'rgba' ? packColor(color) : paletteColorIdForCanvas(doc, color))
  expect(new Set(ids).size).toBe(3)
  return { doc, layer, words, colors, ids }
}

it.each(['rgba', 'indexed'] as const)('%s contiguous fill crosses 64px boundaries but leaves a disconnected match alone', format => {
  const { doc, layer, words, colors, ids } = fixture(format)
  words.fill(ids[0]); words[width + 1] = ids[1]
  for (let y = 62; y < 67; y++) words.fill(ids[1], y * width + 60, y * width + 131)
  const original = words.slice(), expected = words.slice()
  for (let y = 62; y < 67; y++) expected.fill(ids[2], y * width + 60, y * width + 131)
  const edit = floodFill(doc, layer, 61, 62, colors[2])!
  expect(edit.before.size).toBe(71 * 5)
  expect(words).toEqual(expected)
  const entry = commitPixelEdit(doc, edit, 'fill')!
  entry.undo(); expect(words).toEqual(original)
  entry.redo(); expect(words).toEqual(expected)
})

it.each(['rgba', 'indexed'] as const)('%s overlapping translation reads the original source across both tile axes', format => {
  const { doc, layer, words, ids } = fixture(format)
  for (let i = 0; i < words.length; i++) words[i] = ids[(i + Math.floor(i / width)) % 3]
  const original = words.slice(), expected = words.slice()
  const rect = { x: 60, y: 61, width: 70, height: 6 }, target = { ...rect, x: 63, y: 63 }
  const source = captureSelectionTransform(doc, rect, layer)!
  for (let y = 0; y < rect.height; y++) expected.fill(0, (rect.y + y) * width + rect.x, (rect.y + y) * width + rect.x + rect.width)
  for (let y = 0; y < rect.height; y++) {
    const start = (rect.y + y) * width + rect.x
    expected.set(original.subarray(start, start + rect.width), (target.y + y) * width + target.x)
  }
  const preview = applySelectionTranslationPreview(doc, source, target, false, null, layer)
  expect(words).toEqual(expected)
  restoreSelectionTranslationPreview(doc, preview); expect(words).toEqual(original)
  const edit = applySelectionTranslationCommit(doc, source, target, false, layer)!
  expect(words).toEqual(expected)
  const entry = commitPixelEdit(doc, edit, 'translate')!
  entry.undo(); expect(words).toEqual(original)
  entry.redo(); expect(words).toEqual(expected)
})
