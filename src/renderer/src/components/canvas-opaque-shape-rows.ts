import type { ShapeRow } from '@/core/shape-outline-rows'
import { deviceAlignedPixelRect, type CanvasDeviceScale } from '@/core/canvas-render-plan'
import type { RgbaColor } from '@shared/types-color'
import type { RasterContext2D } from './canvas-selection-renderer'

export function fillOpaqueShapeRows(context: RasterContext2D, rows: ShapeRow[], copy: { fromX: number; fromY: number; toX: number; toY: number; originX: number; originY: number },
  width: number, height: number, zoom: number, scale: CanvasDeviceScale, colorAt: (x: number, y: number) => RgbaColor): boolean {
  let sampled = false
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
    const first = deviceAlignedPixelRect(copy.originX, copy.originY, zoom, left, row.y, scale)
    const last = deviceAlignedPixelRect(copy.originX, copy.originY, zoom, right, row.y, scale)
    context.fillRect(first.x, first.y, last.x + last.width - first.x, first.height)
  }
  return true
}
