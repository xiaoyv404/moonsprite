import { deviceAlignedCoordinate, normalizeCanvasDeviceScale } from '@/core/canvas-render-plan'
import type { SelectionRect } from '@shared/types-selection'
import type { RasterContext2D } from './canvas-selection-renderer'
import type { CanvasCompositeBlitter } from './canvas-composite-cache-blitter'

/** Where a visible rectangle sits inside the source surface and in the document. */
export interface ViewCacheRect {
  /** Rectangle inside the source surface, in source pixels. */
  x: number
  y: number
  width: number
  height: number
  /** Document position of that rectangle's origin. */
  documentX: number
  documentY: number
}

interface Entry { canvas: OffscreenCanvas; x: number; y: number; right: number; bottom: number }
const MAX_PIXELS = 8 * 1024 * 1024
const MAX_ENTRIES = 9
// Magnified views keep a padded neighbourhood so small pans reuse the entry.
const PAD_DEVICE_PIXELS = 128

/**
 * Device-resolution presentation cache shared by both zoom directions.
 *
 * Magnified views sample few source pixels but need integer device edges, so
 * entries are built with the aligned pixel blitter. Minified views sample the
 * whole document, so entries are built once and then refreshed per edited
 * rectangle instead of every frame. In both cases presenting is a 1:1 copy.
 */
export class CanvasViewCache {
  private entries: Entry[] = []
  private source: OffscreenCanvas | ImageBitmap | null = null
  private zoom = 0
  private scaleX = 0
  private scaleY = 0
  private pixels = 0
  constructor(private readonly createCanvas: (width: number, height: number) => OffscreenCanvas = (width, height) => new OffscreenCanvas(width, height)) {}

  private evict(): void {
    const entry = this.entries.shift()
    if (!entry) return
    this.pixels -= entry.canvas.width * entry.canvas.height
    entry.canvas.width = 0; entry.canvas.height = 0
  }

  clear(): void {
    while (this.entries.length) this.evict()
    this.source = null
  }

  /**
   * @param rect Visible rectangle, source-local plus its document position.
   * @param changes Document rectangles rewritten since the previous draw, or
   * null when the whole source must be read again.
   * @returns false when this cache cannot serve the view and the caller must
   * blit the source itself.
   */
  draw(context: RasterContext2D, source: OffscreenCanvas | ImageBitmap, blitter: CanvasCompositeBlitter, zoom: number,
    originX: number, originY: number, rect: ViewCacheRect, changes: readonly SelectionRect[] | null): boolean {
    if (!source || !(zoom > 0) || rect.width <= 0 || rect.height <= 0) return false
    const scale = normalizeCanvasDeviceScale(blitter.currentDevicePixelRatio)
    if (!(scale.x > 0) || !(scale.y > 0)) return false
    const magnified = zoom * scale.x >= 1 && zoom * scale.y >= 1
    // Fractional device translations must retain their original sampling phase.
    if (magnified && (Math.abs(originX * scale.x - Math.round(originX * scale.x)) > 1e-7
      || Math.abs(originY * scale.y - Math.round(originY * scale.y)) > 1e-7)) return false
    if (this.source !== source || this.zoom !== zoom || this.scaleX !== scale.x || this.scaleY !== scale.y) {
      this.clear()
      this.source = source; this.zoom = zoom; this.scaleX = scale.x; this.scaleY = scale.y
    }
    const edgeX = (value: number): number => Math.round(deviceAlignedCoordinate(value * zoom, scale.x) * scale.x)
    const edgeY = (value: number): number => Math.round(deviceAlignedCoordinate(value * zoom, scale.y) * scale.y)
    const index = this.entries.findIndex(entry => rect.x >= entry.x && rect.y >= entry.y
      && rect.x + rect.width <= entry.right && rect.y + rect.height <= entry.bottom)
    let entry = index >= 0 ? this.entries.splice(index, 1)[0] : undefined
    const rebuild = !entry || changes === null
    if (rebuild) {
      const padX = magnified ? Math.max(1, Math.floor(PAD_DEVICE_PIXELS / (zoom * scale.x))) : 0
      const padY = magnified ? Math.max(1, Math.floor(PAD_DEVICE_PIXELS / (zoom * scale.y))) : 0
      const left = Math.max(0, rect.x - padX), top = Math.max(0, rect.y - padY)
      const right = Math.min(source.width, rect.x + rect.width + padX), bottom = Math.min(source.height, rect.y + rect.height + padY)
      const pixelsWide = edgeX(right) - edgeX(left), pixelsHigh = edgeY(bottom) - edgeY(top)
      const pixels = pixelsWide * pixelsHigh
      if (pixelsWide <= 0 || pixelsHigh <= 0 || pixels > MAX_PIXELS) return false
      if (!entry || entry.canvas.width !== pixelsWide || entry.canvas.height !== pixelsHigh) {
        if (entry) { this.pixels -= entry.canvas.width * entry.canvas.height; entry.canvas.width = 0; entry.canvas.height = 0 }
        while (this.entries.length && (this.entries.length >= MAX_ENTRIES || this.pixels + pixels > MAX_PIXELS)) this.evict()
        entry = { canvas: this.createCanvas(pixelsWide, pixelsHigh), x: left, y: top, right, bottom }
        this.pixels += pixels
      } else {
        this.pixels -= entry.canvas.width * entry.canvas.height
        while (this.entries.length && this.pixels + pixels > MAX_PIXELS) this.evict()
        this.pixels += pixels
        entry.x = left; entry.y = top; entry.right = right; entry.bottom = bottom
      }
      const target = entry.canvas.getContext('2d')
      if (!target) { this.evict(); return false }
      target.imageSmoothingEnabled = false
      target.clearRect(0, 0, pixelsWide, pixelsHigh)
      if (magnified) {
        target.setTransform(scale.x, 0, 0, scale.y, 0, 0)
        blitter.drawAlignedPixelRegion(target, source, -edgeX(left) / scale.x, -edgeY(top) / scale.y,
          zoom, left, top, left, top, right - left, bottom - top)
      } else {
        target.drawImage(source, left, top, right - left, bottom - top, 0, 0, pixelsWide, pixelsHigh)
      }
    } else if (changes.length) {
      if (!entry) return false
      const target = entry.canvas.getContext('2d')
      if (!target) return false
      target.imageSmoothingEnabled = false
      // One source pixel on either side keeps a fractional patch edge from
      // leaving a column of the previous frame behind.
      const pad = Math.ceil(1 / Math.min(zoom * scale.x, zoom * scale.y))
      for (const change of changes) {
        const x0 = Math.max(entry.x, Math.floor(rect.x + change.x - rect.documentX - pad))
        const y0 = Math.max(entry.y, Math.floor(rect.y + change.y - rect.documentY - pad))
        const x1 = Math.min(entry.right, Math.ceil(rect.x + change.x + change.width - rect.documentX + pad))
        const y1 = Math.min(entry.bottom, Math.ceil(rect.y + change.y + change.height - rect.documentY + pad))
        if (x1 <= x0 || y1 <= y0) continue
        const left = edgeX(x0) - edgeX(entry.x), top = edgeY(y0) - edgeY(entry.y)
        target.drawImage(source, x0, y0, x1 - x0, y1 - y0, left, top,
          edgeX(x1) - edgeX(entry.x) - left, edgeY(y1) - edgeY(entry.y) - top)
      }
    }
    if (!entry) return false
    this.entries.push(entry)
    const documentX = rect.documentX + (entry.x - rect.x)
    const documentY = rect.documentY + (entry.y - rect.y)
    const destX = Math.round((originX + documentX * zoom) * scale.x) / scale.x
    const destY = Math.round((originY + documentY * zoom) * scale.y) / scale.y
    context.drawImage(entry.canvas, 0, 0, entry.canvas.width, entry.canvas.height,
      destX, destY, entry.canvas.width / scale.x, entry.canvas.height / scale.y)
    return true
  }
}
