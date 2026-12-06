import type { SpriteDocument } from '@shared/types-document'
import type { AnimationCelSurface } from '@shared/types-animation'
import { createAnimationCelLookup } from '../animation'
import { assignRasterStorage, installDecodedPublication, lazyRuntimeRasterForSurface, rasterStorageIdentity, readSurfacePackedRegion } from '../runtime-raster'
import { TiledRaster } from './tiled'

type Surface = AnimationCelSurface
type Tiles = Array<[number, Uint32Array]>
export interface DecodedPublications {
  tiles: Tiles[]
  owners: { members: Surface[]; version: number }[]
}

function readTiles(s: Surface): Tiles {
  const entries: Tiles = [], runtime = lazyRuntimeRasterForSurface(s)
  let slot = 0
  for (let y = 0; y < s.height; y += 64) for (let x = 0; x < s.width; x += 64, slot++) {
    if (runtime?.tileSize === 64 && !runtime.tileOffsets[slot]) continue
    const words = readSurfacePackedRegion(s, x, y, Math.min(64, s.width - x), Math.min(64, s.height - y))
    if (words.some(Boolean)) entries.push([slot, words])
  }
  return entries
}

/** Consume only a freshly decoded document. Group logical aliases separately
 * from file resources: two unrelated cels can reference identical bytes. */
export function packDecodedPublications(doc: SpriteDocument): DecodedPublications {
  const layers = doc.layers.filter(l => !l.kind && !l.background), timeline = doc.animation
  const ids = new Set(layers.map(l => l.id)), cels = timeline?.cels.filter(c => ids.has(c.layerId) && c.surface) ?? []
  const parent = new Map<Surface, Surface>()
  const root = (s: Surface) => {
    let r = s
    while (parent.has(r)) r = parent.get(r)!
    if (r !== s) parent.set(s, r)
    return r
  }
  const link = (s: Surface, target?: Surface) => {
    if (target && root(s) !== root(target)) parent.set(root(s), root(target))
  }
  if (timeline) {
    const lookup = createAnimationCelLookup(timeline), groups = new Map<string, string>()
    const at = (layer: string, frame: string) => lookup.resolve(lookup.at(layer, frame))?.surface
    for (const cel of cels) link(cel.surface!, lookup.resolve(cel)?.surface)
    for (const layer of layers) {
      link(layer, at(layer.id, timeline.activeFrameId))
      if (!layer.linkedContentId) continue
      const other = groups.get(layer.linkedContentId)
      if (!other) { groups.set(layer.linkedContentId, layer.id); continue }
      for (const frame of timeline.frames) {
        const s = at(layer.id, frame.id)
        if (s) link(s, at(other, frame.id))
      }
    }
  }
  const members = new Map<Surface, Surface[]>()
  // Mask editing resolves linked slots to their canonical mask. Keep the
  // stored slot payloads independent, even when they reuse archive bytes.
  const masks = [...timeline?.layerMasks ?? [], ...timeline?.groupMasks ?? []].map(entry => entry.mask)
  for (const s of new Set<Surface>([...layers, ...cels.map(c => c.surface!), ...masks])) {
    const owner = root(s), group = members.get(owner)
    if (group) group.push(s)
    else members.set(owner, [s])
  }
  const packed: DecodedPublications = { owners: [], tiles: [] }, resources = new Map<object, Map<string, number>>()
  for (const [source, group] of members) {
    const key = rasterStorageIdentity(source), shape = `${source.format}:${source.width}:${source.height}`
    const shapes = resources.get(key) ?? new Map<string, number>()
    if (!shapes.has(shape)) {
      shapes.set(shape, packed.tiles.length); resources.set(key, shapes); packed.tiles.push(readTiles(source))
    }
    packed.owners.push({ members: group, version: shapes.get(shape)! })
  }
  // No raster resource may be released before every owner has been read.
  for (const { members: group } of packed.owners) for (const s of group) {
    if (s.format === 'rgba') s.pixels = new Uint8ClampedArray(0)
    else s.pixels = new Uint32Array(0)
    delete s.runtimeRaster
  }
  return packed
}

export function installDecodedPublications(packed: DecodedPublications): void {
  const versions = new Map<number, TiledRaster>()
  for (const { members: [first, ...aliases], version } of packed.owners) {
    let raster = versions.get(version)
    if (!raster) {
      raster = TiledRaster.takeDecodedTiles(first.width, first.height, first.format, packed.tiles[version]); versions.set(version, raster)
    }
    installDecodedPublication(first, raster)
    for (const member of aliases) assignRasterStorage(member, first)
  }
}
