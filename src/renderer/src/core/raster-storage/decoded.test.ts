import { afterEach, expect, it, vi } from 'vitest'
import { animationCelAt, cloneAnimationCelsForLayer, duplicateAnimationFrame, linkAnimationFrameCels, syncActiveAnimationLayer } from '../animation'
import { decodeDocumentFileAsync } from '../document-files'
import { createDocument, duplicateLayer } from '../document-model'
import { encodeProject, encodeProjectSaveAsync } from '../project-format'
import { withPackedRasterPointEdit } from '../raster-packed-edit'
import { publishedRaster, tiledContentIdentity } from './surface'

const flag = 'VITE_MOONSPRITE_TILED_RASTER'
afterEach(() => vi.unstubAllEnvs())

it.each(['rgba', 'indexed'] as const)('opens %s linked frames and layers without binding the independent frame to their owner', async format => {
  vi.stubEnv(flag, '0')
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
  const legacy = await decodeDocumentFileAsync(file, path)
  expect(publishedRaster(legacy.layers[0])).toBeNull()
  vi.stubEnv(flag, '1')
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
