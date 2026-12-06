import { deviceAlignedPixelRect, type CanvasDeviceScale } from '@/core/canvas-render-plan'
import type { SolidBrushPreviewRowSpan } from '@/core/tools-brush'
import type { CanvasOverlayDamage } from './canvas-overlay-damage'

type Band = SolidBrushPreviewRowSpan & { bottom: number }
const bandsByFootprint = new WeakMap<readonly SolidBrushPreviewRowSpan[], Band[]>()

function bandsFor(rows: readonly SolidBrushPreviewRowSpan[]) {
  let bands = bandsByFootprint.get(rows)
  if (bands) return bands
  bands = []
  for (const row of rows) {
    const last = bands.at(-1)
    if (last && last.bottom + 1 === row.y && last.left === row.left && last.right === row.right) last.bottom = row.y
    else bands.push({ ...row, bottom: row.y })
  }
  bandsByFootprint.set(rows, bands)
  return bands
}

/** One fill for the union, including at subpixel zoom where aligned pixels can overlap. */
export function fillSolidTip(context: CanvasRenderingContext2D, rows: readonly SolidBrushPreviewRowSpan[], x: number, y: number,
  document: { width: number; height: number }, plan: { originX: number; originY: number }, zoom: number, scale: CanvasDeviceScale,
  damage: CanvasOverlayDamage) {
  context.beginPath()
  for (const band of bandsFor(rows)) {
    const left = Math.max(0, x + band.left), right = Math.min(document.width - 1, x + band.right)
    const top = Math.max(0, y + band.y), bottom = Math.min(document.height - 1, y + band.bottom)
    if (right < left || bottom < top) continue
    const first = deviceAlignedPixelRect(plan.originX, plan.originY, zoom, left, top, scale)
    const last = deviceAlignedPixelRect(plan.originX, plan.originY, zoom, right, bottom, scale)
    const width = last.x + last.width - first.x, height = last.y + last.height - first.y
    context.rect(first.x, first.y, width, height)
    damage.include({ ...first, width, height }, scale, 1)
  }
  context.fill()
}
