import type { SpriteDocument } from '@shared/types-document'
import type { RasterLayer } from '@shared/types-layer'
import { cooperativeCopy } from './cooperative-copy'
import { publishedRaster } from './raster-storage/surface'
import { lazyRuntimeRasterForSurface } from './runtime-raster'

/** The live layer surfaces already represent the active frame. Preserve cel
 * ordering and linked masks, without copying pixel data from other cels. */
export async function gradientWorkerSnapshot(source: SpriteDocument, valid: () => boolean) {
  const transfers: ArrayBuffer[] = []
  const copies = new Map<object, Uint8ClampedArray | Uint32Array | Uint8Array | Int32Array>()
  let deadline = performance.now() + 3
  const checkpoint = async () => {
    if (!valid()) throw new Error('Gradient snapshot cancelled')
    if (performance.now() >= deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      deadline = performance.now() + 3
    }
  }
  const copy = async <T extends Uint8ClampedArray | Uint32Array | Uint8Array | Int32Array>(bytes: T): Promise<T> => {
    const cached = copies.get(bytes)
    if (cached) return cached as T
    const result = await cooperativeCopy(bytes, valid)
    copies.set(bytes, result)
    transfers.push(result.buffer as ArrayBuffer)
    return result
  }
  const surface = async <T extends RasterLayer>(layer: T): Promise<T> => {
    await checkpoint()
    // Reading a published surface's mutable pixels getter demotes every alias.
    const metadata = Object.getOwnPropertyDescriptors(layer)
    delete (metadata as PropertyDescriptorMap).pixels
    delete (metadata as PropertyDescriptorMap).runtimeRaster
    delete (metadata as PropertyDescriptorMap).freeTileSources
    const result = Object.defineProperties({}, metadata) as T
    const tiled = publishedRaster(layer)
    const runtime = lazyRuntimeRasterForSurface(layer)
    if (!tiled && !runtime) { result.pixels = await copy(layer.pixels); return result }
    result.pixels = layer.format === 'rgba' ? new Uint8ClampedArray(0) : new Uint32Array(0)
    if (runtime) {
      result.runtimeRaster = { ...runtime, data: await copy(runtime.data), tileOffsets: await copy(runtime.tileOffsets) }
    } else if (tiled) {
      const tiles = [...tiled.tiles()]
      const data = new Uint8Array(tiles.reduce((sum, tile) => sum + tile.byteLength, 0))
      const tileOffsets = new Int32Array(Math.ceil(layer.width / tiled.tileSize) * Math.ceil(layer.height / tiled.tileSize))
      let offset = 0
      for (const tile of tiles) {
        await checkpoint()
        tileOffsets[tile.index] = offset + 1
        data.set(new Uint8Array(tiled.copyTile(tile.index)!.buffer), offset)
        offset += tile.byteLength
      }
      result.runtimeRaster = { kind: 'sparse-tiles-v1', format: layer.format, width: layer.width, height: layer.height,
        tileSize: tiled.tileSize, data, tileOffsets }
      transfers.push(data.buffer, tileOffsets.buffer)
    }
    return result
  }
  const document: SpriteDocument = { ...source, layers: [], customBrushes: undefined, referenceImages: undefined,
    canvasReferences: undefined, timelapse: undefined, tilesets: undefined, animation: undefined }
  for (const layer of source.layers) document.layers.push(await surface(layer))
  const timeline = source.animation
  if (timeline) {
    const layerMasks = [], groupMasks = []
    for (const entry of timeline.layerMasks ?? []) layerMasks.push({ ...entry, mask: await surface(entry.mask) })
    for (const entry of timeline.groupMasks ?? []) groupMasks.push({ ...entry, mask: await surface(entry.mask) })
    document.animation = { ...timeline, cels: timeline.cels.map(({ id, layerId, frameId, linkedCelId, zIndex, opacity }) => ({ id, layerId, frameId, linkedCelId, zIndex, opacity })), layerMasks, groupMasks }
  }
  return { document, transfers }
}
