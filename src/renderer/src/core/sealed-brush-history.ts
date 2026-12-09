import type { RasterLayer } from '@shared/types-layer'
import type { HistoryEntry, PixelEdit } from './history'
import { BrushEditMap } from './brush-edit-index'
import { getLayerStorageOrigin } from './document-model'
import { withRasterHistoryEdit } from './raster-packed-edit'
import { visitBrushPage, type BrushHistoryPage } from './brush-history-pages'
import { queueBrushCompaction } from './brush-history-compaction'

export function sealBrushHistory(edit: PixelEdit, layer: RasterLayer, resolveLayer: () => RasterLayer, label: string, frameId: string | undefined, linked: string[]): HistoryEntry | null {
  if (!(edit.before instanceof BrushEditMap) || !(edit.after instanceof BrushEditMap) || !edit.dirtyRect || edit.before.size < 65536 || edit.points || edit.runs || edit.denseRegion || edit.layerOffset) return null
  const pages: BrushHistoryPage[] | null = edit.before.sealPairs(edit.after)
  if (!pages) return null
  const frame = edit.before.frame.storageFrame(getLayerStorageOrigin(layer))
  const replay = (undo: boolean) => {
    const target = resolveLayer(), origin = getLayerStorageOrigin(target)
    withRasterHistoryEdit(target, raster => {
      for (const page of pages) visitBrushPage(page, (offset, length, before, after) => {
        let key = page.id * 256 + offset
        while (length) {
          const column = key % frame.stride, count = Math.min(length, frame.stride - column)
          const x = column + frame.x - origin.x, y = Math.floor(key / frame.stride) + frame.y - origin.y
          const left = Math.max(0,x), right = Math.min(target.width,x+count)
          if (y >= 0 && y < target.height && right > left) raster.fillRow(y*target.width + left,right-left,undo ? before : after)
          key += count; length -= count
        }
      })
    })
  }
  queueBrushCompaction(pages)
  // Reserve the raw size even after packing. Stack trimming and compound
  // history must not change underneath an in-flight undo/redo operation.
  return { label, bytes: pages.length * (2*264*4 + 32), undo: () => replay(true), redo: () => replay(false),
    affectedLayerIds: linked.length ? linked : [edit.layerId], invalidation: linked.length > 1 ? {kind:'full'} : {kind:'region',frameId,rect:{...edit.dirtyRect}} }
}
