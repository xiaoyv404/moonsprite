import type { GradientDither, GradientStop, GradientType } from '@shared/types-brush'
import type { RasterLayer } from '@shared/types-layer'
import type { RgbaColor } from '@shared/types-color'
import type { SelectionMask } from '@shared/types-selection'
import type { SpriteDocument } from '@shared/types-document'
import { beginPixelEdit, preparePixelEdit, recordPixel, type PixelEdit } from './history'
import { cacheRasterContentBounds, cachedRasterContentBounds, expandLayerToRect, getLayerStorageOrigin, isLayerEffectivelyLocked, isLayerMask, layerIndexAt, markLayerContentChanged, normalizeLayerPackedValue, paletteColorIdForCanvas, readLayerColor, readLayerPacked, writeLayerPacked } from './document-model'
import { createFillPixelRecorder } from './fill-pixel-recorder'
import { withPackedRasterEdit } from './raster-packed-edit'
import { blendOver, packColor } from './raster'
import { magicWandSelection, selectionContains, type MagicWandRegionOptions } from './selection'
import { createGradientColorSampler, normalizeGradientStops, resolveRadialGradientGeometry, type GradientGeometryOptions } from './gradient-color'
import { createLinearDitherPreviewSampler } from './gradient-dither-preview'

export { createGradientColorSampler, gradientAmountAt, gradientColorAt, gradientColorForAmount, GRADIENT_DITHER_PRESETS, interpolateRgbaColor, normalizeGradientStops, resolveRadialGradientGeometry } from './gradient-color'
export type { GradientGeometryOptions, RadialGradientGeometry } from './gradient-color'

/** Snaps a gradient endpoint to one of sixteen evenly spaced directions. */
export const constrainGradientEndpoint = (
  start: { x: number; y: number },
  end: { x: number; y: number }
): { x: number; y: number } => {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const distance = Math.hypot(dx, dy)
  if (distance === 0) return { ...end }
  const step = Math.PI / 8
  const angle = Math.atan2(dy, dx)
  const snappedAngle = Math.round(angle / step) * step
  // Keep the snapped endpoint continuous. Rounding here would turn the
  // diagonal direction back into an arbitrary integer slope at short drags.
  const normalizeCoordinate = (value: number): number => Math.abs(value - Math.round(value)) < 1e-10 ? Math.round(value) : value
  return {
    x: normalizeCoordinate(start.x + Math.cos(snappedAngle) * distance),
    y: normalizeCoordinate(start.y + Math.sin(snappedAngle) * distance)
  }
}

/** Resolves the color-matched area that a gradient is allowed to paint. */
export const gradientRegionSelection = (
  document: SpriteDocument,
  layer: RasterLayer,
  start: { x: number; y: number },
  tolerance = 0,
  contiguous = true,
  options?: MagicWandRegionOptions
): SelectionMask | null => magicWandSelection(document, layer, start.x, start.y, tolerance, contiguous, 0, options)

const gradientPaintValue = (document: SpriteDocument, layer: RasterLayer, index: number, color: RgbaColor): number => {
  if (color.a === 0) {
    // A transparent gradient source is source-over no-op, including hidden
    // RGB channels on an already transparent destination.
    return readLayerPacked(document, layer, index)
  }
  if (color.a === 255) return layer.format === 'rgba' ? packColor(color) : paletteColorIdForCanvas(document, color)
  return layer.format === 'rgba'
    ? packColor(blendOver(readLayerColor(document, layer, index), color))
    : paletteColorIdForCanvas(document, blendOver(readLayerColor(document, layer, index), color))
}

const DENSE_GRADIENT_MIN_PIXELS = 64 * 64

// Stop as soon as dense history is cheaper. Large masks with only a few set
// pixels keep point-sized history and don't allocate bounding-box snapshots.
const sparseGradientOffsets = (left: number, top: number, width: number, height: number, selection?: SelectionMask | null, region?: SelectionMask | null): number[] | null => {
  if (!selection?.mask && !region?.mask) return null
  const offsets: number[] = []
  const limit = Math.min(4096, Math.floor(width * height / 32))
  for (let y = top; y < top + height; y++) {
    const cropRow = (source: SelectionMask | null | undefined) => {
      if (!source?.mask) return null
      const start = (y - source.y) * source.width + left - source.x
      return source.mask.subarray(start, start + width)
    }
    const a = cropRow(selection), b = cropRow(region)
    const row = (a ?? b)!
    let x = row.indexOf(1)
    while (x >= 0) {
      if (a && b && b[x] !== 1) {
        const next = b.indexOf(1, x + 1)
        if (next < 0) break
        x = row.indexOf(1, next)
        continue
      }
      offsets.push((y - top) * width + x)
      if (offsets.length > limit) return null
      x = row.indexOf(1, x + 1)
    }
  }
  return offsets
}

// A bin whose endpoint colors agree is constant throughout a two-stop ramp.
// Ambiguous bins use the exact sampler, including half-byte rounding ties.
const opaqueLinearRow = (start: { x: number; y: number }, end: { x: number; y: number }, stops: readonly GradientStop[], left: number, right: number) => {
  const dx = end.x - start.x, dy = end.y - start.y
  const length = dx * dx + dy * dy
  const first = stops[0].color, last = stops[1].color
  const dr = last.r - first.r, dg = last.g - first.g, db = last.b - first.b
  const pack = (t: number) => (Math.round(first.r + dr * t) | (Math.round(first.g + dg * t) << 8) | (Math.round(first.b + db * t) << 16) | 0xff000000) >>> 0
  const bins = 4096, colors = new Uint32Array(bins)
  let previous = pack(0)
  for (let i = 0; i < bins; i++) {
    const next = pack((i + 1) / bins)
    if (previous === next) colors[i] = previous
    previous = next
  }
  const startPacked = pack(0), endPacked = pack(1)
  return (y: number, target: Uint32Array, offset: number): void => {
    const row = (y - start.y) * dy
    for (let x = left; x < right; x++) {
      const numerator = (x - start.x) * dx + row
      const t = numerator / length
      target[offset++] = numerator <= 0 ? startPacked : numerator >= length ? endPacked : colors[Math.floor(t * bins)] || pack(t)
    }
  }
}

const createOpaqueRgbaGradientSampler = (
  start: { x: number; y: number },
  end: { x: number; y: number },
  type: GradientType,
  geometryOptions: GradientGeometryOptions,
  stops: readonly GradientStop[]
): ((x: number, y: number) => number) | null => {
  const packedStops = stops.map((stop) => packColor(stop.color))
  const packedForAmount = (amount: number): number => {
    if (amount <= stops[0].position) return packedStops[0]
    const lastIndex = stops.length - 1
    if (amount >= stops[lastIndex].position) return packedStops[lastIndex]
    let rightIndex = 1
    while (rightIndex < stops.length && stops[rightIndex].position < amount) rightIndex += 1
    const left = stops[rightIndex - 1]
    const right = stops[rightIndex]
    const span = right.position - left.position
    const progress = span === 0 ? 0 : (amount - left.position) / span
    const red = Math.round(left.color.r + (right.color.r - left.color.r) * progress)
    const green = Math.round(left.color.g + (right.color.g - left.color.g) * progress)
    const blue = Math.round(left.color.b + (right.color.b - left.color.b) * progress)
    return (red | (green << 8) | (blue << 16) | 0xff000000) >>> 0
  }
  if (type === 'radial') {
    if (geometryOptions.angle) return null
    const geometry = resolveRadialGradientGeometry(start, end, geometryOptions)
    return (x, y) => {
      if (geometry.radiusX === 0 && geometry.radiusY === 0) return packedForAmount(0)
      const distanceX = Math.abs(x - geometry.center.x)
      const distanceY = Math.abs(y - geometry.center.y)
      const normalizedX = geometry.radiusX === 0 ? (distanceX === 0 ? 0 : Number.POSITIVE_INFINITY) : distanceX / geometry.radiusX
      const normalizedY = geometry.radiusY === 0 ? (distanceY === 0 ? 0 : Number.POSITIVE_INFINITY) : distanceY / geometry.radiusY
      return packedForAmount(Math.max(0, Math.min(1, Math.hypot(normalizedX, normalizedY))))
    }
  }
  const deltaX = end.x - start.x
  const deltaY = end.y - start.y
  const lengthSquared = deltaX * deltaX + deltaY * deltaY
  if (lengthSquared === 0) return () => packedForAmount(0)
  return (x, y) => packedForAmount(Math.max(0, Math.min(1, ((x - start.x) * deltaX + (y - start.y) * deltaY) / lengthSquared)))
}

const applyDenseGradient = (
  document: SpriteDocument,
  layer: RasterLayer,
  edit: PixelEdit,
  left: number,
  top: number,
  right: number,
  bottom: number,
  sampleColor: (x: number, y: number) => RgbaColor,
  samplePacked: ((x: number, y: number) => number) | null,
  sampleRow: ((y: number, target: Uint32Array, offset: number) => void) | null,
  selection?: SelectionMask | null,
  paintRegion?: SelectionMask | null
): PixelEdit | null => {
  const width = right - left
  const height = bottom - top
  const before = new Uint32Array(width * height)
  const after = new Uint32Array(width * height)
  const changed = new Uint8Array(width * height)
  const storageOrigin = getLayerStorageOrigin(layer)
  let count = 0
  let dirtyLeft = right
  let dirtyTop = bottom
  let dirtyRight = left
  let dirtyBottom = top
  const rgbaWords = layer.format === 'rgba' && layer.pixels.byteOffset % 4 === 0
    ? new Uint32Array(layer.pixels.buffer as ArrayBuffer, layer.pixels.byteOffset, layer.pixels.byteLength / 4)
    : null
  const localLeft = left - layer.offsetX
  const localTop = top - layer.offsetY
  const opaque = Boolean(samplePacked || sampleRow)
  const previousBounds = opaque ? cachedRasterContentBounds(layer, document.palette) : undefined
  preparePixelEdit(document, edit)
  if (rgbaWords && sampleRow) {
    const selectionMask = selection?.mask, regionMask = paintRegion?.mask
    for (let row = 0; row < height; row++) {
      const y = top + row, offset = row * width
      const layerStart = (localTop + row) * layer.width + localLeft
      before.set(rgbaWords.subarray(layerStart, layerStart + width), offset)
      sampleRow(y, after, offset)
      const selectionStart = selectionMask ? (y - selection!.y) * selection!.width + left - selection!.x : 0
      const regionStart = regionMask ? (y - paintRegion!.y) * paintRegion!.width + left - paintRegion!.x : 0
      let first = width, last = -1, rowCount = 0
      for (let x = 0; x < width; x++) {
        const i = offset + x
        if ((selectionMask && selectionMask[selectionStart + x] !== 1) || (regionMask && regionMask[regionStart + x] !== 1)) {
          after[i] = before[i]
        } else if (after[i] !== before[i]) {
          changed[i] = 1
          if (rowCount++ === 0) first = x
          last = x
        }
      }
      if (!rowCount) continue
      if (!count) markLayerContentChanged(layer)
      rgbaWords.set(after.subarray(offset + first, offset + last + 1), layerStart + first)
      count += rowCount
      dirtyLeft = Math.min(dirtyLeft, left + first)
      dirtyRight = Math.max(dirtyRight, left + last + 1)
      dirtyTop = Math.min(dirtyTop, y)
      dirtyBottom = y + 1
    }
  } else {
    const rowPixels = sampleRow ? new Uint32Array(width) : null
    for (let y = top; y < bottom; y += 1) {
      if (sampleRow) sampleRow(y, rowPixels!, 0)
      for (let x = left; x < right; x += 1) {
        const index = (y - layer.offsetY) * layer.width + x - layer.offsetX
        const current = rgbaWords ? rgbaWords[index] : readLayerPacked(document, layer, index)
        const denseOffset = (y - top) * width + x - left
        // History restores the entire dense rectangle, including selected pixels
        // whose gradient value is already correct or whose source is transparent.
        before[denseOffset] = current
        after[denseOffset] = current
        const selected = (!selection?.mask || selectionContains(selection, x, y))
          && (!paintRegion?.mask || selectionContains(paintRegion, x, y))
        // Dense history patches cover the complete rectangle. Preserve untouched
        // pixels too, otherwise undo/redo writes zeroes outside a masked region.
        if (!selected) {
          continue
        }
        const next = rowPixels ? rowPixels[x - left] : samplePacked
          ? samplePacked(x, y)
          : normalizeLayerPackedValue(document, layer, gradientPaintValue(document, layer, index, sampleColor(x, y)))
        if (current === next) continue
        if (count === 0) markLayerContentChanged(layer)
        after[denseOffset] = next
        changed[denseOffset] = 1
        count += 1
        if (x < dirtyLeft) dirtyLeft = x
        if (y < dirtyTop) dirtyTop = y
        if (x + 1 > dirtyRight) dirtyRight = x + 1
        if (y + 1 > dirtyBottom) dirtyBottom = y + 1
        if (rgbaWords) rgbaWords[index] = next
        else writeLayerPacked(document, layer, index, next)
      }
    }
  }
  if (count === 0) return null
  // An opaque gradient only adds coverage. Even masked edits can extend the
  // exact cached bounds without another full-layer alpha scan before drawing.
  if (previousBounds !== undefined) {
    const x = Math.min(dirtyLeft - layer.offsetX, previousBounds?.x ?? Infinity)
    const y = Math.min(dirtyTop - layer.offsetY, previousBounds?.y ?? Infinity)
    const rightEdge = Math.max(dirtyRight - layer.offsetX, previousBounds ? previousBounds.x + previousBounds.width : 0)
    const bottomEdge = Math.max(dirtyBottom - layer.offsetY, previousBounds ? previousBounds.y + previousBounds.height : 0)
    cacheRasterContentBounds(layer, document.palette, { x, y, width: rightEdge - x, height: bottomEdge - y })
  } else if (opaque && !selection?.mask && !paintRegion?.mask && localLeft === 0 && localTop === 0 && width === layer.width && height === layer.height) {
    cacheRasterContentBounds(layer, document.palette, { x: 0, y: 0, width, height })
  }
  edit.denseRegion = {
    x: left - layer.offsetX + storageOrigin.x,
    y: top - layer.offsetY + storageOrigin.y,
    width,
    height,
    before,
    after,
    changed,
    count
  }
  edit.dirtyRect = { x: dirtyLeft, y: dirtyTop, width: dirtyRight - dirtyLeft, height: dirtyBottom - dirtyTop }
  return edit
}

/** Applies one gradient as a single undoable pixel edit. */
export const applyGradient = (
  document: SpriteDocument,
  layer: RasterLayer,
  start: { x: number; y: number },
  end: { x: number; y: number },
  startColor: RgbaColor,
  endColor: RgbaColor,
  selection?: SelectionMask | null,
  dither: GradientDither = 'none',
  paintRegion?: SelectionMask | null,
  type: GradientType = 'linear',
  geometryOptions: GradientGeometryOptions = {},
  gradientStops?: readonly GradientStop[]
): PixelEdit | null => {
  if (paintRegion === null || isLayerEffectivelyLocked(document, layer)) return null
  const left = Math.ceil(Math.max(0, selection?.x ?? 0, paintRegion?.x ?? 0))
  const top = Math.ceil(Math.max(0, selection?.y ?? 0, paintRegion?.y ?? 0))
  const right = Math.min(document.width, selection ? selection.x + selection.width : document.width, paintRegion ? paintRegion.x + paintRegion.width : document.width)
  const bottom = Math.min(document.height, selection ? selection.y + selection.height : document.height, paintRegion ? paintRegion.y + paintRegion.height : document.height)
  if (right <= left || bottom <= top) return null
  const area = (right - left) * (bottom - top)
  const offsets = area >= DENSE_GRADIENT_MIN_PIXELS ? sparseGradientOffsets(left, top, right - left, bottom - top, selection, paintRegion) : null
  if (offsets?.length === 0) return null
  const sparseBlank = layer.width === 1 && layer.height === 1 && (layer.format === 'rgba' ? layer.pixels[3] === 0 : layer.pixels[0] === 0)
  const originalPixels = sparseBlank ? layer.pixels : null
  const originalWidth = layer.width
  const originalHeight = layer.height
  const originalOffsetX = layer.offsetX
  const originalOffsetY = layer.offsetY
  let paintLeft = left, paintTop = top, paintRight = right, paintBottom = bottom
  if (offsets) {
    paintLeft = right
    paintTop = bottom
    paintRight = left
    paintBottom = top
    for (const offset of offsets) {
      const x = left + offset % (right - left), y = top + Math.floor(offset / (right - left))
      paintLeft = Math.min(paintLeft, x)
      paintTop = Math.min(paintTop, y)
      paintRight = Math.max(paintRight, x + 1)
      paintBottom = Math.max(paintBottom, y + 1)
    }
  }
  if (!expandLayerToRect(layer, paintLeft, paintTop, paintRight, paintBottom)) return null
  const restoreEmptyExpansion = (): void => {
    if (!sparseBlank) return
    layer.width = originalWidth
    layer.height = originalHeight
    layer.offsetX = originalOffsetX
    layer.offsetY = originalOffsetY
    layer.pixels = originalPixels!
  }
  const sampleColor = createGradientColorSampler(startColor, endColor, start, end, dither, type, geometryOptions, gradientStops)
  const edit = beginPixelEdit(layer.id)
  if (area >= DENSE_GRADIENT_MIN_PIXELS) {
    if (offsets) {
      preparePixelEdit(document, edit)
      withPackedRasterEdit(layer, raster => {
        const record = createFillPixelRecorder(document, layer, edit, offsets.length, raster)
        for (const offset of offsets) {
          const x = left + offset % (right - left), y = top + Math.floor(offset / (right - left))
          const index = (y - layer.offsetY) * layer.width + x - layer.offsetX
          record(index, raster.read(index), gradientPaintValue(document, layer, index, sampleColor(x, y)))
        }
      })
      if (edit.points?.count) return edit
      restoreEmptyExpansion()
      return null
    }
    const stops = normalizeGradientStops(gradientStops, startColor, endColor)
    const opaqueRgba = document.colorMode === 'rgba' && (!document.pixelFormat || document.pixelFormat === 'rgba32')
      && layer.format === 'rgba' && !isLayerMask(layer) && stops.every(stop => stop.color.a === 255)
    const samplePacked = opaqueRgba && dither === 'none' ? createOpaqueRgbaGradientSampler(start, end, type, geometryOptions, stops) : null
    let sampleRow = null
    if (opaqueRgba && type === 'linear') {
      if (dither !== 'none') {
        sampleRow = createLinearDitherPreviewSampler(startColor, endColor, start, end, dither, left, right, gradientStops).writeSourceRow
      } else if (stops.length === 2 && stops[0].position === 0 && stops[1].position === 1) {
        sampleRow = opaqueLinearRow(start, end, stops, left, right)
      }
    }
    const denseEdit = applyDenseGradient(document, layer, edit, left, top, right, bottom, sampleColor, samplePacked, sampleRow, selection, paintRegion)
    if (!denseEdit) restoreEmptyExpansion()
    return denseEdit
  }
  for (let y = top; y < bottom; y += 1) for (let x = left; x < right; x += 1) {
    if (selection?.mask && !selectionContains(selection, x, y)) continue
    if (paintRegion?.mask && !selectionContains(paintRegion, x, y)) continue
    const index = layerIndexAt(layer, x, y)
    if (index === null) continue
    const color = sampleColor(x, y)
    recordPixel(document, layer, edit, index, gradientPaintValue(document, layer, index, color))
  }
  if (edit.before.size > 0) return edit
  restoreEmptyExpansion()
  return null
}
