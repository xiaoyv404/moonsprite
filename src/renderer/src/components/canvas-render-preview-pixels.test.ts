import { describe, expect, it, vi } from 'vitest'
import { createDocument } from '@/core/document-model'
import { sessionFromDocument } from '@/store/workspace-session'
import { unboundedShapePreview } from '@/core/shape-preview'
import { deviceAlignedPixelRect } from '@/core/canvas-render-plan'
import { brushPreviewCoverage, canvasPreviewDisplayColor, createCanvasPreviewPixels } from './canvas-render-preview-pixels'

it.each([1.25, 0.3])('draws clipped opaque outlines at zoom %s and declines nonuniform previews', zoom => {
  const document = createDocument('preview', 128, 128, 'rgba'), s = sessionFromDocument(document)
  Object.assign(s, { tool: 'shape', shapeKind: 'rectangle-outline', brushSize: 16, brushOpacity: 100 })
  const fillRect = vi.fn(), copy = { fromX: 3, fromY: 4, toX: 94, toY: 111, originX: 2.5, originY: 1.5, x: 0, y: 0 }
  const deviceScale = { x: 2, y: 2 }, bounds = { x: -4, y: 20, width: 110, height: 64 }, color = { r: 9, g: 18, b: 50, a: 255 }
  const { drawOpaqueShapeRows } = createCanvasPreviewPixels({ document, currentSession: s, currentActiveLayer: document.layers[0],
    compositePointSamplerRef: { current: null }, compositeReplacementSamplerRef: { current: null }, repeatCopies: [copy],
    deviceScale, view: { ...s.view, zoom }, context: { fillRect } } as unknown as Parameters<typeof createCanvasPreviewPixels>[0])
  expect(drawOpaqueShapeRows(bounds, 35, 6, color, null)).toBe(true)
  const cover = (dest: Set<string>, x: number, y: number, w: number, h: number) => {
    for (let j = 2*y; j < 2*(y+h); j++) for (let i = 2*x; i < 2*(x+w); i++) dest.add(`${i},${j}`)
  }
  const actual = new Set<string>(), expected = new Set<string>()
  for (const [x,y,w,h] of fillRect.mock.calls) cover(actual, x, y, w, h)
  for (const p of unboundedShapePreview(bounds, s.shapeKind, 35, 6, 16)) {
    if (p.x < copy.fromX || p.x >= copy.toX || p.y < copy.fromY || p.y >= copy.toY) continue
    const r = deviceAlignedPixelRect(copy.originX, copy.originY, zoom, p.x, p.y, deviceScale)
    cover(expected, r.x, r.y, r.width, r.height)
  }
  expect(actual).toEqual(expected)
  expect(fillRect.mock.calls.length).toBeLessThanOrEqual(2*(copy.toY-copy.fromY))
  fillRect.mockClear()
  expect(drawOpaqueShapeRows({ x: 5, y: 10, width: 80, height: 75 }, 0, 0, color, null)).toBe(true)
  expect(fillRect.mock.calls.length).toBe(4)
  expect(drawOpaqueShapeRows(bounds, 35, 6, { ...color, a: 127 }, null)).toBe(false)
  expect(drawOpaqueShapeRows(bounds, 35, 6, color, bounds)).toBe(false)
})

describe('canvas preview pixel composition', () => {
  it('applies brush opacity to preview coverage', () => {
    expect(brushPreviewCoverage(255, 50)).toBe(128)
    expect(brushPreviewCoverage(128, 25)).toBe(32)
  })

  it('keeps onion skin visible beneath a transparent eraser preview', () => {
    const onionColor = { r: 255, g: 64, b: 64, a: 128 }

    expect(canvasPreviewDisplayColor({ r: 0, g: 0, b: 0, a: 0 }, false, onionColor)).toEqual(onionColor)
  })

  it('leaves an opaque pencil preview unchanged', () => {
    const paintColor = { r: 24, g: 96, b: 208, a: 255 }

    expect(canvasPreviewDisplayColor(paintColor, false, { r: 255, g: 64, b: 64, a: 128 })).toEqual(paintColor)
  })
})
