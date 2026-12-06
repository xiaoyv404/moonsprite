import { afterEach, expect, it, vi } from 'vitest'
import { animationCelAt, duplicateAnimationFrame, linkAnimationFrameCels, syncActiveAnimationLayer } from '../animation'
import { createDocument, duplicateLayer, getLayerContentRevision } from '../document-model'
import { beginPixelEdit } from '../history'
import { readSurfacePackedRegion } from '../runtime-raster'
import { paintBrush } from '../tools-brush'
import { publishedRaster } from './surface'

const flag = 'VITE_MOONSPRITE_TILED_RASTER', w = 132, h = 69
afterEach(() => vi.unstubAllEnvs())

it.each(['rgba', 'indexed'] as const)('%s: production brush publishes to linked slots, not ordinary copies or retained versions', format => {
  const make = (enabled: boolean) => {
    vi.stubEnv(flag, enabled ? '1' : '0')
    const doc = createDocument('brush', w, h, format), layer = doc.layers[0], timeline = doc.animation!
    const paint = (x: number, y: number, size: number, id: number) => {
      paintBrush(doc, layer, beginPixelEdit(layer.id), x, y, size, doc.palette.find(entry => entry.id === id)!.color, 'square')
    }
    paint(129, 67, 3, 1)
    syncActiveAnimationLayer(doc, layer.id)
    const root = timeline.activeFrameId, independent = duplicateAnimationFrame(doc), linked = duplicateAnimationFrame(doc)
    expect(linkAnimationFrameCels(doc, root, linked, [layer.id])).toBe(true)
    const slot = (id: string) => animationCelAt(timeline, layer.id, id)!.surface!
    return { doc, layer, root: slot(root), copy: slot(independent), linked: slot(linked), paint }
  }
  const dense = make(false), tiled = make(true)
  const before = readSurfacePackedRegion(dense.layer, 0, 0, w, h)
  expect(publishedRaster(dense.layer)).toBeNull()
  const prior = publishedRaster(tiled.layer)!
  expect(prior).toBeTruthy()
  expect(publishedRaster(tiled.copy)).toBe(prior)
  const layerCopy = duplicateLayer(tiled.doc, tiled.layer.id)
  expect(publishedRaster(layerCopy)).toBe(prior)
  const revision = getLayerContentRevision(tiled.layer)
  tiled.paint(64, 63, 7, 2); dense.paint(64, 63, 7, 2)
  const expected = readSurfacePackedRegion(dense.layer, 0, 0, w, h)
  expect(expected).not.toEqual(before)
  const current = publishedRaster(tiled.layer)!
  expect(current).toBeTruthy(); expect(current).not.toBe(prior)
  expect(getLayerContentRevision(tiled.layer)).toBeGreaterThan(revision)
  for (const member of [tiled.layer, tiled.root, tiled.linked]) {
    expect(publishedRaster(member)).toBe(current)
    expect(readSurfacePackedRegion(member, 0, 0, w, h)).toEqual(expected)
  }
  for (const copy of [tiled.copy, layerCopy]) {
    expect(publishedRaster(copy)).toBe(prior)
    expect(readSurfacePackedRegion(copy, 0, 0, w, h)).toEqual(before)
  }
  expect(prior.readRegion(0, 0, w, h)).toEqual(before)
  syncActiveAnimationLayer(tiled.doc, tiled.layer.id)
  expect(publishedRaster(tiled.layer)).toBe(current)
  // Legacy access through a linked cel demotes all its aliases exactly once.
  const escaped = tiled.linked.pixels
  expect(tiled.layer.pixels).toBe(escaped)
  expect(publishedRaster(tiled.root)).toBeNull()
  escaped[0] = 1
  expect(tiled.root.pixels[0]).toBe(1)
  tiled.paint(8, 8, 1, 2)
  dense.paint(8, 8, 1, 2)
  expect(readSurfacePackedRegion(tiled.linked, 8, 8, 1, 1)).toEqual(readSurfacePackedRegion(dense.layer, 8, 8, 1, 1))
  expect(publishedRaster(layerCopy)).toBe(prior)
  expect(current.readRegion(0, 0, w, h)).toEqual(expected)
})
