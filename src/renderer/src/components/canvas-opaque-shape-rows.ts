import type { ShapeRow } from '@/core/shape-outline-rows'
import { deviceAlignedPixelRect, type CanvasDeviceScale } from '@/core/canvas-render-plan'
import type { RgbaColor } from '@shared/types-color'
import type { RasterContext2D } from './canvas-selection-renderer'

export function fillOpaqueShapeRows(context: RasterContext2D, rows: ShapeRow[], copy: { fromX: number; fromY: number; toX: number; toY: number; originX: number; originY: number },
  width: number, height: number, zoom: number, scale: CanvasDeviceScale, colorAt: (x: number, y: number) => RgbaColor): boolean {
  let sampled = false
  // Rows are in raster order. Extend matching left/right strips independently;
  // touching pixels have the same opaque display color even below 1:1 zoom.
  const active = new Map<string, { left: number; right: number; top: number; bottom: number }>()
  const flush = (band: { left: number; right: number; top: number; bottom: number }) => {
    const first = deviceAlignedPixelRect(copy.originX, copy.originY, zoom, band.left, band.top, scale)
    const last = deviceAlignedPixelRect(copy.originX, copy.originY, zoom, band.right, band.bottom, scale)
    context.fillRect(first.x, first.y, last.x + last.width - first.x, last.y + last.height - first.y)
  }
  for (const row of rows) {
    if (row.y < Math.max(0, copy.fromY) || row.y >= Math.min(height, copy.toY)) continue
    const left = Math.max(0, copy.fromX, row.left), right = Math.min(width - 1, copy.toX - 1, row.right)
    if (right < left) continue
    if (!sampled) {
      const display = colorAt(left, row.y)
      if (display.a !== 255) return false
      context.fillStyle = `rgb(${display.r} ${display.g} ${display.b})`
      sampled = true
    }
    for (const [key, band] of active) if (band.bottom < row.y - 1 || band.bottom > row.y) { flush(band); active.delete(key) }
    const key = `${left}:${right}`, prior = active.get(key)
    if (prior && prior.bottom === row.y - 1) prior.bottom = row.y
    else active.set(key, { left, right, top: row.y, bottom: row.y })
  }
  for (const band of active.values()) flush(band)
  return true
}
