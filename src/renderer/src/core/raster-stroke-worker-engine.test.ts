import { expect, it } from 'vitest'
import { createDocument } from './document-model'
import { beginPixelEdit, commitPixelEdit } from './history'
import { paintBrush, paintLine } from './tools-brush'
import { createRasterStrokeWorkerEngine } from './raster-stroke-worker-engine'
import type { RasterStrokeConfig, RasterStrokeWorkerRequest } from './raster-stroke-worker-protocol'

const base: RasterStrokeConfig = { width: 131, height: 93, size: 64, color: { r: 9, g: 87, b: 231, a: 255 }, opacityScale: 1, inkMode: 'simple' }
const samples = [{ x: 1, y: 2 }, { x: 119, y: 69 }, { x: 57, y: 91 }, { x: 1, y: 2 }, { x: 1, y: 2 }, { x: 139, y: -3 }]
const selectionRect = { x: 15, y: 6, width: 84, height: 56 }
const maskAt = (x: number, y: number) => Number((x + y * 3) % 7 < 3)
const axes = { horizontal: true, vertical: false, rotational: true, diagonalDown: true, diagonalUp: false }
const pivot = { x: 63.5, y: 41 }
const cases: Partial<RasterStrokeConfig>[] = [
  {}, { size: 65, color: { ...base.color, a: 127 }, opacityScale: 0.39 },
  { color: { ...base.color, a: 0 }, opacityScale: 0.76 }, { size: 1, color: { ...base.color, a: 0 } },
  { color: { ...base.color, a: 1 }, opacityScale: 0.01 }, { opacityScale: 0 },
  { inkMode: 'copy-alpha-color', color: { ...base.color, a: 0 }, opacityScale: 0 },
  { inkMode: 'copy-alpha-color', size: 37, color: { ...base.color, a: 71 }, opacityScale: 0.14 },
  { shape: 'square', size: 34, angle: 37, inkMode: 'lock-alpha', opacityScale: 0.57, selection: selectionRect, maskedSelection: true },
  { shape: 'square', size: 18, symmetryAxes: axes, symmetryCenter: pivot, selection: selectionRect },
  { shape: 'square', size: 19, angle: -131, inkMode: 'copy-alpha-color', opacityScale: 0.25, symmetryAxes: axes, symmetryCenter: pivot },
  { shape: 'line', size: 31, angle: 41, optimizedRotation: false, inkMode: 'lock-alpha', symmetryAxes: axes, symmetryCenter: pivot, maskedSelection: true, selection: selectionRect },
  { shape: 'line', size: 34, angle: -71, inkMode: 'copy-alpha-color', color: { ...base.color, a: 198 }, opacityScale: 0.3 },
  { shape: 'line', size: 36, angle: 45, color: { ...base.color, a: 16 }, opacityScale: 0.001 },
  { shape: 'line', size: 28, angle: 0, color: { ...base.color, a: 61 }, selection: selectionRect },
  { shape: 'round', size: 20, inkMode: 'lock-alpha', color: { ...base.color, a: 0 }, symmetryAxes: axes }
]

it.each(cases)('matches paintBrush/paintLine pixels, undo and redo for %o', options => {
  const config = { ...base, ...options }
  const { width, height, size, color, opacityScale, inkMode, shape = 'round', angle = 0, optimizedRotation = true, symmetryAxes, symmetryCenter } = config
  const selection = config.selection && { ...config.selection, mask: config.maskedSelection ? Uint8Array.from({ length: selectionRect.width * selectionRect.height },
    (_, i) => maskAt(selectionRect.x + i % selectionRect.width, selectionRect.y + Math.floor(i / selectionRect.width))) : undefined }
  const doc = createDocument('reference', width, height, 'rgba'), layer = doc.layers[0]
  const baseline = Uint32Array.from({ length: width * height }, (_, i) => i % 11 ? Math.imul(i + 19, 0x9e3779b1) >>> 0 : 0)
  layer.pixels = new Uint8ClampedArray(baseline.slice().buffer)
  const edit = beginPixelEdit(layer.id)
  paintBrush(doc, layer, edit, samples[0].x, samples[0].y, size, color, shape, selection, 'solid', 1, null, undefined, 0, 'paint', undefined,
    symmetryAxes, symmetryCenter, undefined, opacityScale, undefined, false, undefined, 'off', undefined, angle, optimizedRotation, inkMode)
  for (let i = 1; i < samples.length; i++) {
    const from = samples[i - 1], to = samples[i]
    paintLine(doc, layer, edit, from.x, from.y, to.x, to.y, size, color, selection, shape, 'solid', 1, null, undefined, 0, 'paint', undefined,
      'raster', symmetryAxes, symmetryCenter, undefined, { fromAngle: angle, toAngle: angle, fromOpacityScale: opacityScale, toOpacityScale: opacityScale }, 'off', undefined, optimizedRotation, inkMode)
  }
  const expected = new Uint32Array(layer.pixels.buffer).slice()
  const result = baseline.slice(), touched = new Set<number>()
  const handle = createRasterStrokeWorkerEngine()
  const patches: { indices: Uint32Array; before: Uint32Array; after: Uint32Array; count: number }[] = []
  function command(request: RasterStrokeWorkerRequest) {
    let reply = handle(request)
    while (reply?.type === 'need-tiles' || reply?.type === 'patch') {
      if (reply.type === 'need-tiles') {
        expect(reply.rects.length).toBeLessThanOrEqual(8)
        const tiles = reply.rects.map(rect => ({ ...rect, pixels: Uint32Array.from({ length: rect.width * rect.height }, (_, i) =>
          result[(rect.y + Math.floor(i / rect.width)) * width + rect.x + i % rect.width]),
          selectionMask: config.maskedSelection ? Uint8Array.from({ length: rect.width * rect.height }, (_, i) => maskAt(rect.x + i % rect.width, rect.y + Math.floor(i / rect.width))) : undefined }))
        reply = handle({ type: 'tiles', tiles })
      } else {
        const { points, dirtyRect: r } = reply
        expect(points.count).toBeLessThanOrEqual(4096)
        for (let j = 0; j < points.count; j++) {
          const i = points.indices[j], x = i % width, y = Math.floor(i / width)
          if (touched.has(i) || result[i] !== points.before[j] || x < r.x || x >= r.x + r.width || y < r.y || y >= r.y + r.height) throw Error('Invalid patch')
          touched.add(i); result[i] = points.after[j]
        }
        patches.push(points)
        reply = handle({ type: 'patch-ack' })
      }
    }
    return reply
  }
  expect(command({ type: 'begin', config, point: samples[0] })).toEqual({ type: 'ready' })
  expect(command({ type: 'move', points: samples.slice(1, 4) })).toEqual({ type: 'ready' })
  expect(command({ type: 'move', points: samples.slice(4) })).toEqual({ type: 'ready' })
  expect(command({ type: 'finish' })).toEqual({ type: 'finished' })
  expect(result).toEqual(expected)
  const entry = commitPixelEdit(doc, edit, 'reference')
  expect(Boolean(entry)).toBe(Boolean(patches.length))
  for (const redo of [false, true]) {
    if (redo) entry?.redo(); else entry?.undo()
    for (const p of patches) for (let j = 0; j < p.count; j++) result[p.indices[j]] = (redo ? p.after : p.before)[j]
    expect(result).toEqual(new Uint32Array(layer.pixels.buffer))
    expect(result).toEqual(redo ? expected : baseline)
  }
})

it('requests only the touched tiles in a large canvas and drops pending work on cancellation', () => {
  const handle = createRasterStrokeWorkerEngine()
  const reply = handle({ type: 'begin', config: { ...base, width: 30000, height: 30000 }, point: { x: 32, y: 32 } })
  expect(reply).toEqual({ type: 'need-tiles', rects: [{ x: 0, y: 0, width: 64, height: 64 }] })
  expect(handle({ type: 'cancel' })).toBeUndefined()
  expect(handle({ type: 'tiles', tiles: [] })).toBeUndefined()
})

it('rejects missing baseline tiles without producing a patch', () => {
  const handle = createRasterStrokeWorkerEngine()
  handle({ type: 'begin', config: base, point: { x: 2, y: 2 } })
  expect(handle({ type: 'tiles', tiles: [] })).toMatchObject({ type: 'error' })
  expect(handle({ type: 'finish' })).toBeUndefined()
})
