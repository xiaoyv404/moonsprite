import { afterEach, expect, it, vi } from 'vitest'
import { createRasterStrokeEdit } from './async-raster-stroke-edit'
import { createDocument } from './document-model'
import { beginPixelEdit } from './history'
import { withPackedRasterPointEdit } from './raster-packed-edit'
import { assignRasterStorage, readSurfacePackedLocal, shareRasterSurface } from './runtime-raster'
import { initializeBlankTiledSurface } from './raster-storage/surface'

afterEach(() => vi.unstubAllEnvs())

it.each(['0', '1'])('rolls back the original cel after the layer is rebound (tiled=%s)', tiled => {
  const document = createDocument('Stroke', 16, 16, 'rgba'), layer = document.layers[0]
  if (tiled === '1') {
    initializeBlankTiledSurface(layer)
    assignRasterStorage(document.animation!.cels[0].surface!, layer)
  }
  const previous = shareRasterSurface(layer), edit = beginPixelEdit(layer.id)
  const journal = createRasterStrokeEdit(document, layer, edit)
  const color = 0xff112233
  journal.apply({ indices: Uint32Array.of(17), before: Uint32Array.of(0), after: Uint32Array.of(color), count: 1 }, { x: 1, y: 1, width: 1, height: 1 })
  expect(readSurfacePackedLocal(previous, 1, 1)).toBe(color)
  const next = createDocument('Other frame', 16, 16, 'rgba').layers[0]
  // A frame switch moves the layer object onto a different cel of the same size.
  withPackedRasterPointEdit(next, raster => raster.write(17, 0xff336699))
  assignRasterStorage(layer, next)
  journal.rollback()
  expect(readSurfacePackedLocal(previous, 1, 1)).toBe(0)
  expect(readSurfacePackedLocal(layer, 1, 1)).toBe(0xff336699)
  expect(edit.dirtyRect).toBeFalsy()
})
