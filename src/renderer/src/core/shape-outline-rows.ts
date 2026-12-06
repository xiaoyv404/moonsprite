import type { ShapeKind } from '@shared/types-brush'
import type { SelectionRect } from '@shared/types-selection'

/** Inclusive document pixel interval. Each filled primitive is convex on a scanline,
 * including after the rectangular rasterizer's one-neighbour corner-tip removal. */
export interface ShapeRow { y: number; left: number; right: number }
type Boundary = (b: SelectionRect, kind: ShapeKind, w: number, h: number, angle: number, radius: number) => { x: number; y: number }[]

export function thickShapeRows(bounds: SelectionRect, kind: ShapeKind, width: number, height: number, angle: number,
  radius: number, strokeWidth: number, boundary: Boundary): ShapeRow[] | null {
  const thickness = Math.min(64, Math.round(strokeWidth))
  if (!(thickness > 1) || !Number.isFinite(strokeWidth) || (kind !== 'ellipse-outline' && kind !== 'rectangle-outline') ||
    ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isInteger) || bounds.width < 1 || bounds.height < 1) return null
  const rotation = ((angle % 360) + 360) % 360
  const axis = rotation < 1e-9 || 360 - rotation < 1e-9
  function filledRows(b: SelectionRect, r: number) {
    const rows = new Map<number, ShapeRow>()
    if (b.width < 1 || b.height < 1) return rows
    if (axis && kind === 'rectangle-outline' && r === 0) {
      for (let y = b.y; y < b.y + b.height; y++) rows.set(y, { y, left: b.x, right: b.x + b.width - 1 })
    } else {
      // Axis-aligned commits historically rasterize outside the document too (symmetry).
      // Rotated commits instead remove isolated tips *after* clipping to the canvas.
      const originX = axis ? b.x : 0, originY = axis ? b.y : 0
      const points = boundary(axis ? { ...b, x: 0, y: 0 } : b, kind, axis ? b.width : width, axis ? b.height : height, angle, r)
      for (const p of points) {
        const y = p.y + originY, x = p.x + originX, row = rows.get(y)
        if (!row) rows.set(y, { y, left: x, right: x })
        else { row.left = Math.min(row.left, x); row.right = Math.max(row.right, x) }
      }
    }
    return rows
  }
  const outer = filledRows(bounds, radius)
  const inner = filledRows({ x: bounds.x + thickness, y: bounds.y + thickness, width: bounds.width - 2 * thickness,
    height: bounds.height - 2 * thickness }, Math.max(0, radius - thickness))
  const output: ShapeRow[] = []
  for (const row of outer.values()) {
    const hole = inner.get(row.y)
    if (!hole || hole.right < row.left || hole.left > row.right) output.push(row)
    else {
      if (row.left < hole.left) output.push({ ...row, right: hole.left - 1 })
      if (row.right > hole.right) output.push({ ...row, left: hole.right + 1 })
    }
  }
  return output
}
