import { afterEach, expect, it, vi } from 'vitest'
import { createDocument } from './document'
import { beginPixelEdit, commitPixelEdit } from './history'
import { paintBrush, paintLine } from './tools-brush'
import { paintBrush as paintBrushReference } from './__fixtures__/p01-brush-reference'
import * as symmetry from './symmetry'

afterEach(() => vi.restoreAllMocks())

it.each(['round', 'square'] as const)('matches per-stamp lock-alpha pixels and history across %s turns and pressure changes', shape => {
  const make = () => {
    const doc = createDocument('baseline', 96, 96, 'rgba'), layer = doc.layers[0]
    for (let i = 0; i < layer.pixels.length; i++) layer.pixels[i] = i % 4 === 3 ? [0, 128, 255][(i >> 2) % 3] : i % 251
    return { doc, layer, edit: beginPixelEdit(layer.id) }
  }
  const live = make(), reference = make(), before = live.layer.pixels.slice()
  const selection = { x: 10, y: 10, width: 70, height: 70, mask: Uint8Array.from({length: 4900}, (_, i) => i % 5 ? 1 : 0) }
  for (const [x, red, opacity] of [[40, 30, .3], [41, 30, .3], [42, 30, .8], [40, 30, .3], [40, 200, .8], [40, 30, .8]]) {
    for (const [paint, { doc, layer, edit }] of [[paintBrush, live], [paintBrushReference, reference]] as const)
      paint(doc, layer, edit, x, 44, 64, { r: red, g: 168, b: 70, a: 128 }, shape, selection, 'solid', 1, null, undefined, 0, 'paint', undefined, undefined, undefined, undefined, opacity, undefined, false, undefined, 'off', undefined, 27, true, 'lock-alpha')
    expect(live.layer.pixels.every((v,i) => v === reference.layer.pixels[i])).toBe(true)
  }
  const entry = commitPixelEdit(live.doc, live.edit, 'lock alpha')!
  entry.undo(); expect(live.layer.pixels.every((v,i) => v === before[i])).toBe(true)
  entry.redo(); expect(live.layer.pixels.every((v,i) => v === reference.layer.pixels[i])).toBe(true)
})

it('replays a 32-stamp locked-alpha drag and visits only the newly exposed column', () => {
  const replay = (paint: typeof paintBrush, checkDamage: boolean) => {
    const doc = createDocument('timing', 256, 192, 'rgba'), layer = doc.layers[0], edit = beginPixelEdit(layer.id)
    layer.pixels.fill(128)
    let width = 0
    const damage = { span(_y: number, l: number, r: number) { width += r-l }, fallback() { throw Error('unexpected mask fallback') } }
    const start = performance.now()
    for (let x = 80; x < 112; x++) {
      width = 0
      paint(doc, layer, edit, x, 96, 128, { r: 225, g: 80, b: 50, a: 255 }, 'square', null, 'solid', 1, null, undefined, 0, 'paint', undefined, undefined, undefined, undefined, 1, undefined, false, undefined, 'off', undefined, 0, true, 'lock-alpha', checkDamage ? damage : undefined)
      if (checkDamage && width !== (x === 80 ? 128 * 128 : 128)) throw Error(`unexpected written area: ${width}`)
    }
    return { ms: performance.now() - start, pixels: layer.pixels }
  }
  const times = [[], []] as number[][]
  for (let i = 0; i < 4; i++) {
    const ref = replay(paintBrushReference, false), fast = replay(paintBrush, true)
    expect(fast.pixels.every((v, index) => v === ref.pixels[index])).toBe(true)
    if (i) { times[0].push(ref.ms); times[1].push(fast.ms) }
  }
  console.info('Lock Alpha 128px x32 median ms (reference, spans):', times.map(t => t.sort((a,b) => a-b)[1].toFixed(2)))
})

it.each(['round', 'square', 'line'] as const)('preserves translucent %s coverage, pressure, symmetry and history', shape => {
  const document = createDocument('span brush', 160, 160, 'rgba')
  const reference = createDocument('per-pixel brush', 160, 160, 'rgba')
  const layer = document.layers[0], referenceLayer = reference.layers[0]
  for (let i = 0; i < layer.pixels.length; i++) layer.pixels[i] = (i * 13) % 256
  referenceLayer.pixels.set(layer.pixels)
  const before = layer.pixels.slice()
  const edit = beginPixelEdit(layer.id), referenceEdit = beginPixelEdit(referenceLayer.id)
  const axes = { horizontal: true, vertical: true, diagonalUp: false, diagonalDown: false }
  const selection = { x: 0, y: 0, width: 160, height: 160 }
  for (const size of [45, 128]) for (const [x, y, opacity] of [[70, 75, 0.3], [72, 76, 0.3], [74, 76, 0.8], [70, 75, 0.5], [-4, 20, 1]]) {
    const color = { r: 230, g: 30, b: 40, a: 128 }
    paintBrush(document, layer, edit, x, y, size, color, shape, null, 'solid', 1, null, undefined, 0, 'paint', undefined, axes, undefined, undefined, opacity)
    // Frozen pre-P01 implementation keeps this an independent pixel reference.
    paintBrushReference(reference, referenceLayer, referenceEdit, x, y, size, color, shape, selection, 'solid', 1, null, undefined, 0, 'paint', undefined, axes, undefined, undefined, opacity)
    expect(layer.pixels.every((value, index) => value === referenceLayer.pixels[index])).toBe(true)
  }
  const after = layer.pixels.slice()
  const entry = commitPixelEdit(document, edit, 'translucent stroke')!
  entry.undo()
  expect(layer.pixels.every((value, index) => value === before[index])).toBe(true)
  entry.redo()
  expect(layer.pixels.every((value, index) => value === after[index])).toBe(true)
})

it('avoids per-pixel symmetry traversal for translucent pointer segments', () => {
  const document = createDocument('translucent pointer', 1280, 1280, 'rgba')
  const layer = document.layers[0]
  const points = vi.spyOn(symmetry, 'symmetryPoints')
  paintLine(document, layer, beginPixelEdit(layer.id), 300, 300, 340, 310, 128, { r: 230, g: 30, b: 40, a: 128 }, null, 'round')
  expect(points.mock.calls.length).toBeLessThan(100)
  expect(layer.pixels.some(value => value !== 0)).toBe(true)
})
