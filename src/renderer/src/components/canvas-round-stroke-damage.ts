import type { SelectionRect } from '@shared/types-selection'

/** Coalesce all written rows in one pointer event, including intermediate turns. */
export class RoundStrokeDamage {
  readonly bands = new Map<number, SelectionRect>()
  needsEnvelope = false
  private readonly bandHeight: number
  constructor(size: number) { this.bandHeight = Math.max(8, Math.ceil(size / 12)) }
  fallback() { this.needsEnvelope = true }
  span(y: number, left: number, right: number) {
    const key = Math.floor(y / this.bandHeight), rect = this.bands.get(key)
    if (!rect) { this.bands.set(key, { x: left, y, width: right - left, height: 1 }); return }
    const x = Math.min(rect.x, left), top = Math.min(rect.y, y)
    rect.width = Math.max(rect.x + rect.width, right) - x
    rect.height = Math.max(rect.y + rect.height, y + 1) - top
    rect.x = x; rect.y = top
  }
}
