import { expect, it } from 'vitest'
import { createDocument, readLayerPacked, setLayerStorageOrigin } from './document-model'
import { beginPixelEdit, commitPixelEdit, getCommittedPixelChanges, revertPixelEdit } from './history'
import { withPackedRasterPointEdit } from './raster-packed-edit'
import { assignRasterStorage } from './runtime-raster'
import { initializeBlankTiledSurface, publishedRaster } from './raster-storage/surface'

it.each(['rgba', 'indexed'] as const)('compacts %s points and replays the region across tile edges without losing old versions or untouched pixels', format => {
  const w = 70, h = 67, doc = createDocument('area', w, h, format), layer = doc.layers[0], cel = doc.animation!.cels[0].surface!
  initializeBlankTiledSurface(layer)
  assignRasterStorage(cel, layer)
  const base = new Uint32Array(w*h), after = base.slice(), hole = 64*w+64, outside = 1
  base[hole] = after[hole] = format === 'indexed' ? 1 : 0xff123456
  base[outside] = after[outside] = base[hole]
  withPackedRasterPointEdit(layer, r => { r.write(hole, base[hole]); r.write(outside, base[outside]) })
  const initial = publishedRaster(layer)!, edit = beginPixelEdit(layer.id)
  withPackedRasterPointEdit(layer, r => {
    for (let y=50; y<h; y++) for (let x=52; x<w; x++) {
      const i=y*w+x
      if (i===hole) continue
      after[i] = format === 'indexed' ? 1+(i%2) : (0xff000000+i)
      edit.before.set(i, base[i]); edit.after.set(i, after[i]); r.write(i, after[i])
    }
  })
  const painted = publishedRaster(layer)!, entry = commitPixelEdit(doc, edit, 'area', true)!
  expect(getCommittedPixelChanges(entry)?.regionPatches).toHaveLength(1)
  expect(publishedRaster(layer)).toBe(painted)
  for (const [replay, expected] of [[entry.undo, base], [entry.redo, after]] as const) {
    replay(); const version = publishedRaster(layer)!
    expect(publishedRaster(cel)).toBe(version); expect(version.readRegion(0, 0, w, h)).toEqual(expected)
  }
  expect(initial.readRegion(0, 0, w, h)).toEqual(base); expect(painted.readRegion(0, 0, w, h)).toEqual(after)
})

it('clips overlapping runs at a shifted storage origin, undoing last run first', () => {
  const doc = createDocument('runs', 5, 2, 'rgba'), layer = doc.layers[0]
  const edit = beginPixelEdit(layer.id)
  const red = 0xff0000ff, blue = 0xffff0000
  edit.runs = [{ index: 0, length: 4, before: 0, after: red }, { index: 2, length: 2, before: red, after: blue }]
  const entry = commitPixelEdit(doc, edit, 'runs')!
  setLayerStorageOrigin(layer, { x: 1, y: 0 })
  // Only source x=1..3 intersect; the second write must override the first.
  const row = () => Array.from({ length: 5 }, (_, i) => readLayerPacked(doc, layer, i))
  entry.redo(); expect(row()).toEqual([red, blue, blue, 0, 0])
  entry.undo(); expect(row()).toEqual([0, 0, 0, 0, 0])
  setLayerStorageOrigin(layer, { x: 0, y: 0 })
  entry.redo(); revertPixelEdit(doc, edit); expect(row()).toEqual([0, 0, 0, 0, 0])
})

it.each(['rgba','indexed'] as const)('clips %s patch source rows and point coordinates without touching adjacent pixels', format => {
  const doc = createDocument('clip', 4, 3, format), layer = doc.layers[0]
  const edit = beginPixelEdit(layer.id)
  edit.denseRegion = { x: 0, y: 0, width: 3, height: 2,
    before: new Uint32Array([10,11,12,13,14,15]), after: new Uint32Array([20,21,22,23,24,25]),
    changed: new Uint8Array(6).fill(1), count: 6 }
  // Already normalized for either format. Keep this point outside the rectangular patch.
  edit.before.set(7, 0); edit.after.set(7, 1)
  const entry = commitPixelEdit(doc, edit, 'mixed')!
  setLayerStorageOrigin(layer, { x: 1, y: 1 })
  const pixels = () => Array.from({ length: 12 }, (_, i) => readLayerPacked(doc, layer, i))
  entry.redo(); expect(pixels()).toEqual([24,25,1,0, 0,0,0,0, 0,0,0,0])
  entry.undo(); expect(pixels()).toEqual([14,15,0,0, 0,0,0,0, 0,0,0,0])
  entry.redo(); expect(pixels()).toEqual([24,25,1,0, 0,0,0,0, 0,0,0,0])
})
