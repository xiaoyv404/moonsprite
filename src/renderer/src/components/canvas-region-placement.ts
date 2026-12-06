import type { SpriteDocument } from '@shared/types-document'
import { getLayerContentRevision } from '@/core/document-model'
import { rasterStorageIdentity } from '@/core/runtime-raster'
import { intersectRect, subtractRect } from './canvas-composite-cache-geometry'
import type { CompositeRegionSurface } from './canvas-composite-cache-surfaces'

// Only the entire plain region translates rigidly. A backdrop, mask, or
// document-anchored effect must not travel with the moved layer.
export function plainRegionPlacement(doc: SpriteDocument) {
  const l = doc.layers[0]
  if (doc.layers.length !== 1 || doc.groups.length || doc.colorMode !== 'rgba' || doc.animation?.layerMasks?.length ||
    l.kind || l.format !== 'rgba' || !l.visible || l.opacity !== 1 || l.blendMode !== 'normal' || l.layerStyles || l.background || l.groupId || l.clippingMask) return undefined
  return { id: l.id, storage: rasterStorageIdentity(l), revision: getLayerContentRevision(l), width: l.width, height: l.height, x: l.offsetX, y: l.offsetY }
}

export type RegionPlacement = NonNullable<ReturnType<typeof plainRegionPlacement>>

/** Canvas self-draw snapshots the source before writing; `copy` replaces
 * transparent pixels too. Repair uncovered bands from the original raster,
 * including content newly entering from outside the document or viewport. */
export function shiftPlacementRegion(region: CompositeRegionSurface, next: RegionPlacement) {
  const prev = region.placement
  if (!prev || prev.id !== next.id || prev.storage !== next.storage || prev.revision !== next.revision || prev.width !== next.width || prev.height !== next.height) return null
  const dx = next.x - prev.x, dy = next.y - prev.y
  if ((!dx && !dy) || !Number.isInteger(dx) || !Number.isInteger(dy)) return null
  const overlap = intersectRect(region, { x: region.x + dx, y: region.y + dy, width: region.width, height: region.height })
  const ctx = overlap && region.canvas.getContext('2d')
  if (!ctx || !overlap) return null
  ctx.save()
  try {
    ctx.globalCompositeOperation = 'copy'
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(region.bitmap ?? region.canvas, dx, dy)
  } finally { ctx.restore() }
  return subtractRect(region, overlap)
}
