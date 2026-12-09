import { afterEach, expect, it, vi } from 'vitest'
import { createDocument, expandLayerToRect, getLayerStorageOrigin, setLayerStorageOrigin } from './document-model'
import { beginPixelEdit, commitPixelEdit, getCommittedPixelChanges, pixelEditHasChanges, revertPixelEdit } from './history'
import { decodeHistoryDelta, encodeHistoryDelta } from './local-history-archive'
import { captureCommittedHistoryDelta, cloneHistoryDocument, hydrateLocalHistoryDelta } from './local-history-delta'
import { publishedRaster } from './raster-storage/surface'
import { readSurfacePackedRegion } from './runtime-raster'
import { getRasterStrokeAnchorBaseline, publishRasterStrokePatch, rollbackRasterStrokePatches } from './raster-stroke-patches'
import { activateAnimationFrame, animationLayerAtFrame, duplicateAnimationFrame, syncActiveAnimationLayer } from './animation'
import { encodeProject, decodeProject } from './project-format'

const rect = { x: 63, y: 0, width: 2, height: 1 }
const packet = (indices: number[], before: number[], after: number[]) => ({
  indices: Uint32Array.from(indices), before: Uint32Array.from(before), after: Uint32Array.from(after), count: indices.length
})

afterEach(() => vi.unstubAllEnvs())

it.each(['0', '1'])('preserves worker packets through publication, commit and archive replay (tiled=%s)', tiled => {
  vi.stubEnv('VITE_MOONSPRITE_TILED_RASTER', tiled)
  const doc = createDocument('stroke', 66, 1, 'rgba'), layer = doc.layers[0]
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
  vi.stubEnv('VITE_MOONSPRITE_TILED_RASTER', tiled)
  const doc = createDocument('frames', 4, 1, 'rgba'), originalFrame = doc.animation!.activeFrameId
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
