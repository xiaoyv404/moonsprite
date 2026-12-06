import { expect, it, vi } from 'vitest'
import { solidBrushPreviewRowSpans } from '@/core/tools-brush'
import { deviceAlignedPixelRect } from '@/core/canvas-render-plan'
import { CanvasOverlayDamage } from './canvas-overlay-damage'
import { fillSolidTip } from './canvas-solid-tip-fill'

it.each(['round', 'square'] as const)('preserves device coverage of clipped %s tips with fractional zoom and scale', shape => {
  const rows = solidBrushPreviewRowSpans(127, shape, 30), scale = { x: 2, y: 1.5 }
  for (const zoom of [0.35, 2.25]) {
    const rect = vi.fn<(x: number, y: number, w: number, h: number) => void>(), fill = vi.fn()
    const context = { beginPath() {}, rect, fill } as unknown as CanvasRenderingContext2D
    const pixels = (rects: number[][]) => {
      const out = new Set<number>()
      for (const [x, y, w, h] of rects) for (let py = Math.round(y * scale.y); py < Math.round((y + h) * scale.y); py++)
        for (let px = Math.round(x * scale.x); px < Math.round((x + w) * scale.x); px++) out.add(py * 4096 + px)
      return out
    }
    fillSolidTip(context, rows, -50, -30, { width: 100, height: 95 }, { originX: .25, originY: .5 }, zoom, scale, new CanvasOverlayDamage())
    const reference: number[][] = []
    for (const row of rows) {
      const left = Math.max(0, row.left - 50), right = Math.min(99, row.right - 50), y = row.y - 30
      if (left > right || y < 0 || y >= 95) continue
      const a = deviceAlignedPixelRect(.25, .5, zoom, left, y, scale), b = deviceAlignedPixelRect(.25, .5, zoom, right, y, scale)
      reference.push([a.x, a.y, b.x + b.width - a.x, a.height])
    }
    expect(pixels(rect.mock.calls)).toEqual(pixels(reference))
    expect(fill).toHaveBeenCalledOnce() // overlapping rows must not accumulate alpha
  }
})

it('submits one rectangle per move for a 1024px square', () => {
  const rect = vi.fn(), context = { beginPath() {}, rect, fill() {} } as unknown as CanvasRenderingContext2D
  const rows = solidBrushPreviewRowSpans(1024, 'square')
  expect(rows.length).toBe(1024)
  for (let x = 0; x < 30; x++) fillSolidTip(context, rows, x, 0, { width: 2048, height: 2048 }, { originX: 0, originY: 0 }, 1, { x: 1, y: 1 }, new CanvasOverlayDamage())
  expect(rect).toHaveBeenCalledTimes(30)
  expect(rect).toHaveBeenLastCalledWith(29, 0, 1024, 1024)
})
