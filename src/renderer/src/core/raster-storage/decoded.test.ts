import { afterEach, expect, it, vi } from 'vitest'
import { animationCelAt, cloneAnimationCelsForLayer, duplicateAnimationFrame, linkAnimationFrameCels, syncActiveAnimationLayer } from '../animation'
import { decodeDocumentFileAsync } from '../document-files'
import { createDocument, createLayerMask, duplicateLayer, readLayerMaskDisplayColorAt, readLayerVisibleColorAt } from '../document-model'
import { renderLayerMaskThumbnailPixels } from '../animation-thumbnail'
import { compositeDocument } from '../document-composite-region'
import { decodeProject, encodeProject, encodeProjectAsync, encodeProjectSaveAsync } from '../project-format'
import { withPackedRasterPointEdit } from '../raster-packed-edit'
import { prepareRasterStrokePublication } from '../raster-stroke-patches'
import { lazyRuntimeRasterForSurface, readSurfacePackedRegion } from '../runtime-raster'
import { initializeBlankTiledSurface, publishedRaster, tiledContentIdentity } from './surface'

afterEach(() => vi.unstubAllEnvs())

it('opens every project layer on tiled storage so the first stroke needs no conversion', async () => {
  const doc = createDocument('first stroke', 128, 96, 'rgba')
  withPackedRasterPointEdit(doc.layers[0], edit => edit.write(0, 0xff112233))
  const opened = await decodeDocumentFileAsync(encodeProject(doc, { includePreview: false }), 'first-stroke.moonsprite')
  for (const layer of opened.layers) {
    expect(publishedRaster(layer)).toBeTruthy()
    expect(lazyRuntimeRasterForSurface(layer)).toBeNull()
    expect(prepareRasterStrokePublication(layer, new AbortController().signal, () => true)).toBeUndefined()
  }
  expect(readSurfacePackedRegion(opened.layers[0], 0, 0, 1, 1)).toEqual(Uint32Array.of(0xff112233))
})

it('encodes a published layer without materializing or demoting it', async () => {
  const doc = createDocument('encode tiled', 128, 96, 'rgba'), layer = doc.layers[0]
  initializeBlankTiledSurface(layer)
  for (const cel of doc.animation!.cels) if (cel.surface) cel.surface.pixels = layer.pixels
  withPackedRasterPointEdit(layer, edit => edit.write(70, 0xff445566))
  const version = publishedRaster(layer)
  const archive = await encodeProjectAsync(doc, { includePreview: false })
  expect(publishedRaster(layer)).toBe(version)
  expect(readSurfacePackedRegion(decodeProject(archive).layers[0], 70, 0, 1, 1)).toEqual(Uint32Array.of(0xff445566))
})

it('keeps the reopened mask and translucent source published during isolated display, thumbnail and composition', async () => {
  const doc = createDocument('mask', 66, 1, 'rgba'), layer = doc.layers[0], cel = doc.animation!.cels[0]
  layer.opacity = 0.5
  withPackedRasterPointEdit(layer, e => { for (let x = 0; x < 66; x++) e.write(x, 0xff563412) })
  const mask = createLayerMask(cel.id, 66, 1)
  doc.animation!.layerMasks = [{ layerId: layer.id, frameId: cel.frameId, mask }]
  const reopened = await decodeDocumentFileAsync(encodeProject(doc, { includePreview: false }), 'mask.moonsprite')
  const live = reopened.animation!.layerMasks![0].mask, original = publishedRaster(live)!, source = publishedRaster(reopened.layers[0])!
  withPackedRasterPointEdit(live, e => { e.write(63, 0xff606060); e.write(64, 0xff404040) })
  const edited = publishedRaster(live)!
  expect(original.read(64, 0)).toBe(0)
  expect(readLayerMaskDisplayColorAt(live, 62, 0).r).toBe(255)
  expect(readLayerVisibleColorAt(reopened, reopened.layers[0], 64, 0).a).toBe(64)
  expect(renderLayerMaskThumbnailPixels(66, 1, 66, 1, live)[64 * 4]).toBe(64)
  expect(Array.from(compositeDocument(reopened).slice(63 * 4, 65 * 4))).toEqual([18,52,86,48,18,52,86,32])
  expect(publishedRaster(live)).toBe(edited); expect(publishedRaster(reopened.layers[0])).toBe(source)
})

it.each(['rgba', 'indexed'] as const)('opens %s linked frames and layers without binding the independent frame to their owner', async format => {
  const doc = createDocument('decode links', 128, 64, format), source = doc.layers[0]
  const firstWord = format === 'indexed' ? 1 : 0xff123456, nextWord = format === 'indexed' ? 2 : 0xff223344
  withPackedRasterPointEdit(source, edit => edit.write(0, firstWord))
  syncActiveAnimationLayer(doc, source.id)
  const root = doc.animation!.activeFrameId, copy = duplicateAnimationFrame(doc), linked = duplicateAnimationFrame(doc)
  expect(linkAnimationFrameCels(doc, root, linked, [source.id])).toBe(true)
  source.linkedContentId = 'linked layers'
  const peer = duplicateLayer(doc, source.id)
  cloneAnimationCelsForLayer(doc, source.id, peer)
  const file = encodeProject(doc, { includePreview: false }), path = 'linked.moonsprite'
  const opened = await decodeDocumentFileAsync(file, path), layer = opened.layers.find(l => l.id === source.id)!
  const at = (id: string, frame: string) => animationCelAt(opened.animation!, id, frame)!.surface!
  const owner = tiledContentIdentity(layer), copyOwner = tiledContentIdentity(at(source.id, copy))
  expect(owner).toBeTruthy(); expect(copyOwner).toBeTruthy(); expect(copyOwner).not.toBe(owner)
  for (const l of opened.layers) {
    expect(tiledContentIdentity(l)).toBe(owner)
    for (const f of [root, linked]) expect(tiledContentIdentity(at(l.id, f))).toBe(owner)
    expect(tiledContentIdentity(at(l.id, copy))).toBe(copyOwner)
  }
  const before = publishedRaster(layer)!
  withPackedRasterPointEdit(layer, edit => edit.write(0, nextWord))
  for (const l of opened.layers) {
    for (const s of [l, at(l.id, root), at(l.id, linked)]) expect(publishedRaster(s)?.read(0, 0)).toBe(nextWord)
    expect(publishedRaster(at(l.id, copy))?.read(0, 0)).toBe(firstWord)
  }
  expect(before.read(0, 0)).toBe(firstWord)
  const unchanged = await encodeProjectSaveAsync(await decodeDocumentFileAsync(file, path), { includePreview: false })
  expect(unchanged.sourcePath).toBe(path); expect(unchanged.reusableEntries.length).toBeGreaterThan(0)
})
