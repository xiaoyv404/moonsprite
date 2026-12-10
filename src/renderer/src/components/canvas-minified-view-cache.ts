import type { SelectionRect } from '@shared/types-selection'
import type { RasterContext2D } from './canvas-selection-renderer'

/** Everything that decides how one region lands on screen. */
export interface MinifiedViewSpec {
  key: string
  zoom: number
  scaleX: number
  scaleY: number
  originX: number
  originY: number
  /** Region offset inside the cached source surface. */
  sourceX: number
  sourceY: number
  sourceWidth: number
  sourceHeight: number
}

type CanvasFactory = (width: number, height: number) => OffscreenCanvas
const MAX_VIEW_PIXELS = 8 * 1024 * 1024
const sameSpec = (a: MinifiedViewSpec, b: MinifiedViewSpec): boolean => a.key === b.key && a.zoom === b.zoom
  && a.scaleX === b.scaleX && a.scaleY === b.scaleY && a.originX === b.originX && a.originY === b.originY
  && a.sourceX === b.sourceX && a.sourceY === b.sourceY && a.sourceWidth === b.sourceWidth && a.sourceHeight === b.sourceHeight

/**
 * Presentation cache for a zoomed-out view. Reading a document-sized surface
 * through a scaled drawImage makes every frame pay for the whole document, no
 * matter how few pixels the screen shows. Keep the visible part at device
 * resolution instead and refresh only the rectangles an edit touched.
 */
export class CanvasMinifiedViewCache {
  private canvas: OffscreenCanvas | null = null
  private spec: MinifiedViewSpec | null = null
  constructor(private readonly createCanvas: CanvasFactory = (width, height) => new OffscreenCanvas(width, height)) {}

  clear(): void {
    if (this.canvas) { this.canvas.width = 0; this.canvas.height = 0 }
    this.canvas = null
    this.spec = null
  }

  /**
   * @param changes Rectangles in document space redrawn since the previous
   * presentation, or null when the whole source must be read again.
   * @returns false when this view cannot be cached and the caller must blit.
   */
  draw(context: RasterContext2D, source: CanvasImageSource, spec: MinifiedViewSpec, changes: readonly SelectionRect[] | null): boolean {
    const widthDevice = Math.round(spec.sourceWidth * spec.zoom * spec.scaleX)
    const heightDevice = Math.round(spec.sourceHeight * spec.zoom * spec.scaleY)
    if (widthDevice <= 0 || heightDevice <= 0 || widthDevice * heightDevice > MAX_VIEW_PIXELS) return false
    if (!this.canvas || !this.spec || !sameSpec(this.spec, spec) || this.canvas.width !== widthDevice || this.canvas.height !== heightDevice) {
      this.canvas = this.createCanvas(widthDevice, heightDevice)
      this.spec = { ...spec }
      const target = this.canvas.getContext('2d')
      if (!target) { this.clear(); return false }
      target.imageSmoothingEnabled = false
      target.drawImage(source, spec.sourceX, spec.sourceY, spec.sourceWidth, spec.sourceHeight, 0, 0, widthDevice, heightDevice)
    } else if (changes === null) {
      const target = this.canvas.getContext('2d')
      if (!target) return false
      target.imageSmoothingEnabled = false
      target.clearRect(0, 0, widthDevice, heightDevice)
      target.drawImage(source, spec.sourceX, spec.sourceY, spec.sourceWidth, spec.sourceHeight, 0, 0, widthDevice, heightDevice)
    } else if (changes.length) {
      const target = this.canvas.getContext('2d')
      if (!target) return false
      target.imageSmoothingEnabled = false
      // One source pixel on either side keeps a fractional patch edge from
      // leaving a column of the previous frame behind.
      const pad = Math.ceil(1 / Math.min(spec.zoom * spec.scaleX, spec.zoom * spec.scaleY, 1))
      const left = spec.sourceX, top = spec.sourceY
      const right = left + spec.sourceWidth, bottom = top + spec.sourceHeight
      for (const change of changes) {
        const x0 = Math.max(left, Math.floor(change.x - pad)), y0 = Math.max(top, Math.floor(change.y - pad))
        const x1 = Math.min(right, Math.ceil(change.x + change.width + pad)), y1 = Math.min(bottom, Math.ceil(change.y + change.height + pad))
        if (x1 <= x0 || y1 <= y0) continue
        target.drawImage(source, x0 - left, y0 - top, x1 - x0, y1 - y0,
          (x0 - spec.sourceX) * spec.zoom * spec.scaleX, (y0 - spec.sourceY) * spec.zoom * spec.scaleY,
          (x1 - x0) * spec.zoom * spec.scaleX, (y1 - y0) * spec.zoom * spec.scaleY)
      }
    }
    context.drawImage(this.canvas, 0, 0, widthDevice, heightDevice,
      spec.originX + spec.sourceX * spec.zoom, spec.originY + spec.sourceY * spec.zoom,
      widthDevice / spec.scaleX, heightDevice / spec.scaleY)
    return true
  }
}
