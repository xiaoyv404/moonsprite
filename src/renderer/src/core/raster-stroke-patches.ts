import type { SpriteDocument } from '@shared/types-document'
import type { AnimationCelSurface } from '@shared/types-animation'
import type { RasterLayer } from '@shared/types-layer'
import type { SelectionRect } from '@shared/types-selection'
import { getLayerStorageOrigin } from './document-model'
import { unionSelectionRects } from './document-composite-plan'
import type { PixelEdit, PixelEditPoints } from './history'
import { lazyRuntimeRasterForSurface } from './runtime-raster'
export { prepareRasterStrokePublication } from './runtime-raster'
import { withPackedRasterPointEdit } from './raster-packed-edit'

/** Layer-local indices retain the source geometry for undo after a resize. */
export interface RasterStrokeGeometry {
  width: number
  height: number
  origin: { x: number; y: number }
}

export interface RasterStrokePatches extends RasterStrokeGeometry {
  chunks: (PixelEditPoints & { geometry?: RasterStrokeGeometry })[]
  count: number
  bytes: number
}

/** Transport validates and transfers ownership of one tile-sized packet at a time. */
function rememberRasterStrokePatch(document: SpriteDocument, layer: RasterLayer, edit: PixelEdit, points: PixelEditPoints, dirtyRect: SelectionRect): void {
  if (!points.count) return
  const patches = edit.strokePatches ??= {
    chunks: [], width: layer.width, height: layer.height, origin: getLayerStorageOrigin(layer), count: 0, bytes: 0
  }
  edit.frameId ??= document.animation?.activeFrameId
  const origin = getLayerStorageOrigin(layer)
  const sameGeometry = layer.width === patches.width && layer.height === patches.height && origin.x === patches.origin.x && origin.y === patches.origin.y
  patches.chunks.push(sameGeometry ? points : { ...points, geometry: { width: layer.width, height: layer.height, origin } })
  patches.count += points.count
  patches.bytes += points.indices.buffer.byteLength + points.before.buffer.byteLength + points.after.buffer.byteLength + 128
  edit.dirtyRect = edit.dirtyRect ? unionSelectionRects(edit.dirtyRect, dirtyRect) : { ...dirtyRect }
}

export function publishRasterStrokePatch(document: SpriteDocument, layer: RasterLayer, edit: PixelEdit, points: PixelEditPoints, dirtyRect: SelectionRect): void {
  if (!points.count) return
  if (lazyRuntimeRasterForSurface(layer)) throw new Error('Prepare lazy raster storage before publishing a stroke')
  rememberRasterStrokePatch(document, layer, edit, points, dirtyRect)
  withPackedRasterPointEdit(layer, raster => {
    for (let i = 0; i < points.count; i++) raster.write(points.indices[i], points.after[i])
  })
}

function visitRasterStrokePatches(surface: AnimationCelSurface, patches: RasterStrokePatches, side: 'before' | 'after', origin: RasterStrokeGeometry['origin'], write: (index: number, value: number, expected: number) => void): void {
  const undo = side === 'before'
  for (let step = 0; step < patches.chunks.length; step++) {
    const chunk = patches.chunks[undo ? patches.chunks.length - 1 - step : step]
    const source = chunk.geometry ?? patches
    const dx = source.origin.x - origin.x, dy = source.origin.y - origin.y
    const sameGeometry = dx === 0 && dy === 0 && surface.width === source.width && surface.height === source.height
    const values = chunk[side], prior = undo ? chunk.after : chunk.before
    for (let j = 0; j < chunk.count; j++) {
      const i = undo ? chunk.count - 1 - j : j
      let index = chunk.indices[i]
      if (!sameGeometry) {
        const x = index % source.width + dx, y = Math.floor(index / source.width) + dy
        if (x < 0 || y < 0 || x >= surface.width || y >= surface.height) continue
        index = y * surface.width + x
      }
      write(index, values[i], prior[i])
    }
  }
}

export function replayRasterStrokePatches(surface: AnimationCelSurface, patches: RasterStrokePatches, side: 'before' | 'after', origin = patches.origin): void {
  withPackedRasterPointEdit(surface, raster => visitRasterStrokePatches(surface, patches, side, origin, raster.write))
}

/** Only materialized when a later shift-line extends a single-click anchor. */
export function getRasterStrokeAnchorBaseline(edit: PixelEdit, layer: RasterLayer): ReadonlyMap<number, number> {
  if (!edit.strokePatches) return edit.before
  const baseline = new Map<number, number>()
  visitRasterStrokePatches(layer, edit.strokePatches, 'before', getLayerStorageOrigin(layer), (index, value) => baseline.set(index, value))
  return baseline
}

/** A cancelled gesture still owns its original storage even if the frame changed. */
export function rollbackRasterStrokePatches(layer: RasterLayer, edit: PixelEdit, origin = edit.strokePatches?.chunks.at(-1)?.geometry?.origin ?? edit.strokePatches?.origin): void {
  const patches = edit.strokePatches
  if (!patches) return
  // A stale gesture may share storage with an intervening edit. Once another
  // writer owns a pixel, earlier overlapping packets must leave it alone too.
  const conflicts = new Set<number>()
  withPackedRasterPointEdit(layer, raster => visitRasterStrokePatches(layer, patches, 'before', origin ?? patches.origin, (index, value, expected) => {
    if (conflicts.has(index)) return
    if (raster.read(index) === expected) raster.write(index, value)
    else conflicts.add(index)
  }))
  delete edit.strokePatches
  delete edit.dirtyRect
}
