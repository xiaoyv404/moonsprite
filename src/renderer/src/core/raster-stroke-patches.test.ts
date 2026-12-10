import { afterEach, expect, it, vi } from 'vitest'
import type { SpriteDocument } from '@shared/types-document'
import { createDocument, expandLayerToRect, getLayerStorageOrigin, setLayerStorageOrigin } from './document-model'
import { beginPixelEdit, commitPixelEdit, getCommittedPixelChanges, pixelEditHasChanges, revertPixelEdit } from './history'
import { decodeHistoryDelta, encodeHistoryDelta } from './local-history-archive'
import { captureCommittedHistoryDelta, cloneHistoryDocument, hydrateLocalHistoryDelta } from './local-history-delta'
import { initializeBlankTiledSurface, publishedRaster } from './raster-storage/surface'
import { assignRasterStorage, installRuntimeRaster, lazyRuntimeRasterForSurface, readSurfacePackedRegion, shareRasterSurface, surfacePixelsMaterialized } from './runtime-raster'
import { localHistoryDocumentShape } from './local-history-committed-delta'
import { getRasterStrokeAnchorBaseline, prepareRasterStrokePublication, publishRasterStrokePatch, rollbackRasterStrokePatches } from './raster-stroke-patches'
import { activateAnimationFrame, animationLayerAtFrame, duplicateAnimationFrame, syncActiveAnimationLayer } from './animation'
import { encodeProject, decodeProject } from './project-format'

const rect = { x: 63, y: 0, width: 2, height: 1 }

/** Paint-store fixture: one tiled owner shared by the layer and its cels. */
const withTiledStorage = (doc: SpriteDocument, enabled: boolean): void => {
  if (!enabled) return
  const layer = doc.layers[0]
  initializeBlankTiledSurface(layer)
  for (const cel of doc.animation?.cels ?? []) if (cel.surface) assignRasterStorage(cel.surface, layer)
}
const packet = (indices: number[], before: number[], after: number[]) => ({
  indices: Uint32Array.from(indices), before: Uint32Array.from(before), after: Uint32Array.from(after), count: indices.length
})

afterEach(() => vi.unstubAllEnvs())

it.each(['0', '1'])('preserves worker packets through publication, commit and archive replay (tiled=%s)', tiled => {
  const doc = createDocument('stroke', 66, 1, 'rgba'), layer = doc.layers[0]
  withTiledStorage(doc, tiled === '1')
  const edit = beginPixelEdit(layer.id), first = packet([63, 64], [0, 0], [21, 22]), second = packet([64], [22], [23])
  const row = (surface = layer) => Array.from(readSurfacePackedRegion(surface, 62, 0, 4, 1))
  const initial = publishedRaster(layer)
  publishRasterStrokePatch(doc, layer, edit, first, rect)
  publishRasterStrokePatch(doc, layer, edit, second, { x: 64, y: 0, width: 1, height: 1 })
  expect(row()).toEqual([0, 21, 23, 0])
  expect(edit.before.size + edit.after.size).toBe(0)
  expect(pixelEditHasChanges(edit)).toBe(true)
  const version = publishedRaster(layer)
  const entry = commitPixelEdit(doc, edit, 'stroke', true)!
  const changes = getCommittedPixelChanges(entry)!
  expect(changes.xs.length + changes.regionPatches.length).toBe(0)
  expect(changes.strokePatches?.chunks[0]).toBe(first)
  expect(entry.invalidation).toEqual({ kind: 'region', rect, frameId: doc.animation!.activeFrameId })
  const delta = captureCommittedHistoryDelta(doc, entry)!
  expect(delta.stroke?.patches).toBe(changes.strokePatches)
  expect(delta.patches).toHaveLength(0)
  const copy = cloneHistoryDocument(doc), reopened = hydrateLocalHistoryDelta(copy, decodeHistoryDelta(encodeHistoryDelta(delta)))
  for (const [document, history] of [[doc, entry], [copy, reopened]] as const) {
    history.undo(); expect(row(document.layers[0])).toEqual([0, 0, 0, 0])
    history.redo(); expect(row(document.layers[0])).toEqual([0, 21, 23, 0])
  }
  if (tiled === '1') {
    expect(Array.from(initial!.readRegion(62, 0, 4, 1))).toEqual([0, 0, 0, 0])
    expect(Array.from(version!.readRegion(62, 0, 4, 1))).toEqual([0, 21, 23, 0])
  }
})

it.each(['0', '1'])('saves both independent frames and replays inactive-frame history (tiled=%s)', tiled => {
  const doc = createDocument('frames', 4, 1, 'rgba'), originalFrame = doc.animation!.activeFrameId
  withTiledStorage(doc, tiled === '1')
  const paintedFrame = duplicateAnimationFrame(doc), layer = doc.layers[0], edit = beginPixelEdit(layer.id)
  const area = { x: 0, y: 0, width: 3, height: 1 }, red = 0xff0000ff, blue = 0xffff0000
  const write = () => {
    publishRasterStrokePatch(doc, layer, edit, packet([1, 1, 2], [0, red, 0], [red, blue, red]), area)
    publishRasterStrokePatch(doc, layer, edit, packet([1], [blue], [red]), area)
  }
  const row = (document: typeof doc, frameId: string) => Array.from(readSurfacePackedRegion(animationLayerAtFrame(document, layer.id, frameId)!, 0, 0, 4, 1))
  write(); rollbackRasterStrokePatches(layer, edit)
  expect(row(doc, paintedFrame)).toEqual([0, 0, 0, 0])
  expect(pixelEditHasChanges(edit)).toBe(false)
  write()
  const entry = commitPixelEdit(doc, edit, 'paint', true)!
  const delta = captureCommittedHistoryDelta(doc, entry)!
  const saved = decodeProject(encodeProject(doc))
  const restored = hydrateLocalHistoryDelta(saved, decodeHistoryDelta(encodeHistoryDelta(delta)))
  for (const [document, history] of [[doc, entry], [saved, restored]] as const) {
    activateAnimationFrame(document, originalFrame)
    expect(row(document, paintedFrame)).toEqual([0, red, red, 0])
    history.undo(); expect(row(document, paintedFrame)).toEqual([0, 0, 0, 0])
    history.redo(); expect(row(document, paintedFrame)).toEqual([0, red, red, 0])
    expect(document.animation!.activeFrameId).toBe(originalFrame)
    expect(row(document, originalFrame)).toEqual([0, 0, 0, 0])
  }
})

it('maps a growing layer across packets and retains a newer overlapping writer during cancellation', () => {
  const doc = createDocument('expand', 2, 1, 'rgba'), layer = doc.layers[0], edit = beginPixelEdit(layer.id)
  const area = { x: 0, y: 0, width: 2, height: 1 }, first = packet([0, 1], [0, 0], [1, 2])
  publishRasterStrokePatch(doc, layer, edit, first, area)
  expect(expandLayerToRect(layer, -1, 0, 2, 2)).toBe(true)
  publishRasterStrokePatch(doc, layer, edit, packet([0, 2, 5], [0, 2, 0], [4, 3, 5]), { x: -1, y: 0, width: 3, height: 2 })
  syncActiveAnimationLayer(doc, layer.id)
  expect([...getRasterStrokeAnchorBaseline(edit, layer)].sort()).toEqual([[0, 0], [1, 0], [2, 0], [5, 0]])
  const entry = commitPixelEdit(doc, edit, 'paint', true)!
  const delta = captureCommittedHistoryDelta(doc, entry)!
  const saved = cloneHistoryDocument(doc), restored = hydrateLocalHistoryDelta(saved, decodeHistoryDelta(encodeHistoryDelta(delta)))
  const row = (document: typeof doc) => Array.from(readSurfacePackedRegion(document.layers[0], 0, 0, 3, 2))
  for (const [document, history] of [[doc, entry], [saved, restored]] as const) {
    history.undo(); expect(row(document)).toEqual([0, 0, 0, 0, 0, 0])
    history.redo(); expect(row(document)).toEqual([4, 1, 3, 0, 0, 5])
  }
  // Another writer restores index 2 to a value written by the first packet.
  publishRasterStrokePatch(doc, layer, beginPixelEdit(layer.id), packet([2], [3], [2]), area)
  rollbackRasterStrokePatches(layer, edit, getLayerStorageOrigin(layer))
  expect(row(doc)).toEqual([0, 0, 2, 0, 0, 0])
})

function lazyFixture() {
  // Two visible bytes in a logical 256 MiB raster. Install 17 stored tiles
  // so preparation must yield at least once even on a fast machine.
  const width = 8192, height = 8192, tileSize = 64, doc = createDocument('lazy stroke', 1, 1, 'rgba')
  doc.width = width; doc.height = height
  const layer = doc.layers[0], cel = doc.animation!.cels[0].surface!
  const tileOffsets = new Int32Array(width / tileSize * height / tileSize), data = new Uint8Array(17 * tileSize * tileSize * 4)
  for (let i = 0; i < 17; i++) tileOffsets[i] = 1 + i * tileSize * tileSize * 4
  data[0] = 7; data[16 * tileSize * tileSize * 4] = 9
  const runtime = { kind: 'sparse-tiles-v1' as const, format: 'rgba' as const, width, height, tileSize, tileOffsets, data }
  for (const surface of [layer, cel]) {
    surface.width = width; surface.height = height
    installRuntimeRaster(surface, runtime)
  }
  return { doc, layer, cel, runtime }
}

it('prepares only stored tiles of a 256 MiB lazy layer and publishes to aliases without dense access', async () => {
  const { doc, layer, cel } = lazyFixture(), alias = shareRasterSurface(layer), shape = localHistoryDocumentShape(doc)
  const edit = beginPixelEdit(layer.id)
  const first = packet([0], [7], [10]), area = { x: 0, y: 0, width: 1, height: 1 }
  expect(() => publishRasterStrokePatch(doc, layer, edit, first, area)).toThrow('Prepare lazy raster storage')
  expect(edit.strokePatches).toBeUndefined()
  expect(surfacePixelsMaterialized(layer)).toBe(false)
  await prepareRasterStrokePublication(layer, new AbortController().signal, () => true)
  const baseline = publishedRaster(layer)!
  expect(Array.from(baseline.tiles())).toHaveLength(2)
  expect(publishedRaster(cel)).toBe(baseline)
  expect(publishedRaster(alias)).toBe(baseline)
  expect(localHistoryDocumentShape(doc)).toBe(shape)
  publishRasterStrokePatch(doc, layer, edit, packet([0], [7], [10]), { x: 0, y: 0, width: 1, height: 1 })
  expect(publishedRaster(cel)?.read(0, 0)).toBe(10)
  expect(publishedRaster(cel)?.read(1024, 0)).toBe(9)
  expect(surfacePixelsMaterialized(layer)).toBe(false)
  expect(surfacePixelsMaterialized(alias)).toBe(false)
  const entry = commitPixelEdit(doc, edit, 'paint', true)!
  expect(captureCommittedHistoryDelta(doc, entry)?.stroke?.patches).toBe(edit.strokePatches)
  entry.undo(); expect(publishedRaster(alias)?.read(0, 0)).toBe(7)
  entry.redo(); rollbackRasterStrokePatches(alias, edit); expect(publishedRaster(cel)?.read(0, 0)).toBe(7)
})

it('leaves a superseded preflight and every lazy alias untouched between batches', async () => {
  const { layer, runtime, cel } = lazyFixture(), controller = new AbortController()
  const work = prepareRasterStrokePublication(layer, controller.signal, () => true)
  controller.abort()
  await expect(work).rejects.toMatchObject({ name: 'AbortError' })
  expect(lazyRuntimeRasterForSurface(cel)).toBe(runtime)
  expect(lazyRuntimeRasterForSurface(layer)).toBe(runtime)
  expect(surfacePixelsMaterialized(layer)).toBe(false)
  expect(publishedRaster(layer)).toBeNull()
})

it('replays sparse indices relative to storage origin and clips pixels beyond shifted bounds', () => {
  const doc = createDocument('shift', 3, 2, 'rgba'), layer = doc.layers[0], edit = beginPixelEdit(layer.id)
  const row = () => Array.from(readSurfacePackedRegion(layer, 0, 0, 3, 2))
  setLayerStorageOrigin(layer, { x: -2, y: 5 })
  publishRasterStrokePatch(doc, layer, edit, packet([0, 2, 3, 5], [0, 0, 0, 0], [1, 2, 3, 4]), { x: 0, y: 0, width: 3, height: 2 })
  const entry = commitPixelEdit(doc, edit, 'shift')!
  revertPixelEdit(doc, edit)
  expect(row()).toEqual([0, 0, 0, 0, 0, 0])
  expect(edit.strokePatches?.origin).toEqual(getLayerStorageOrigin(layer))
  setLayerStorageOrigin(layer, { x: -1, y: 6 })
  entry.redo(); expect(row()).toEqual([0, 4, 0, 0, 0, 0])
  entry.undo(); expect(row()).toEqual([0, 0, 0, 0, 0, 0])
})
