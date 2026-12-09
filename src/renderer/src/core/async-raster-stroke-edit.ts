import type { SpriteDocument } from '@shared/types-document'
import type { RasterLayer } from '@shared/types-layer'
import type { SelectionRect } from '@shared/types-selection'
import type { PixelEdit, PixelEditPoints } from './history'
import { publishRasterStrokePatch, rollbackRasterStrokePatches } from './raster-stroke-patches'
import { shareRasterSurface } from './runtime-raster'

/** Keep an alias to the gesture's original storage so rollback can safely run
 * even if a frame change has rebound the editable layer to a different cel. */
export function createRasterStrokeEdit(document: SpriteDocument, layer: RasterLayer, edit: PixelEdit) {
  const original = shareRasterSurface(layer)
  return {
    apply(points: PixelEditPoints, rect: SelectionRect): void {
      publishRasterStrokePatch(document, layer, edit, points, rect)
    },
    rollback(): void { rollbackRasterStrokePatches(original, edit) }
  }
}
