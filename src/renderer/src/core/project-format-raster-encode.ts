import { type RasterFormat, type RuntimeRasterTiles } from '@shared/types-raster'
import type { TiledRaster } from './raster-storage/tiled'
import {
  type RasterDataEncoding,
  SPARSE_TILE_SIZE,
  SPARSE_TILE_HEADER_BYTES,
  SPARSE_TILE_ENTRY_BYTES,
  SPARSE_TILE_MAGIC
} from './project-format-manifest-types'

export const toU8 = (array: Uint8ClampedArray | Uint32Array): Uint8Array => new Uint8Array(array.buffer, array.byteOffset, array.byteLength)

export interface EncodedRasterData {
  data: Uint8Array
  encoding: RasterDataEncoding
}

const tileContainsContent = (pixels: Uint8ClampedArray | Uint32Array, format: RasterFormat, width: number, startX: number, startY: number, tileWidth: number, tileHeight: number): boolean => {
  for (let y = 0; y < tileHeight; y += 1) {
    let index = (startY + y) * width + startX
    const end = index + tileWidth
    if (format === 'rgba' && pixels instanceof Uint8ClampedArray) {
      for (; index < end; index += 1) {
        const offset = index * 4
        if (pixels[offset] !== 0 || pixels[offset + 1] !== 0 || pixels[offset + 2] !== 0 || pixels[offset + 3] !== 0) return true
      }
    } else if (format === 'indexed' && pixels instanceof Uint32Array) {
      for (; index < end; index += 1) if (pixels[index] !== 0) return true
    }
  }
  return false
}

export const encodeSparseRasterData = (pixels: Uint8ClampedArray | Uint32Array, format: RasterFormat, width: number, height: number): EncodedRasterData => {
  const raw = toU8(pixels)
  const tiles: Array<{
    x: number
    y: number
    width: number
    height: number
    data: Uint8Array
  }> = []
  let payloadBytes = 0
  for (let y = 0; y < height; y += SPARSE_TILE_SIZE)
    for (let x = 0; x < width; x += SPARSE_TILE_SIZE) {
      const tileWidth = Math.min(SPARSE_TILE_SIZE, width - x)
      const tileHeight = Math.min(SPARSE_TILE_SIZE, height - y)
      if (!tileContainsContent(pixels, format, width, x, y, tileWidth, tileHeight)) continue
      const bytes = new Uint8Array(tileWidth * tileHeight * 4)
      for (let row = 0; row < tileHeight; row += 1) {
        const sourceOffset = ((y + row) * width + x) * 4
        bytes.set(raw.subarray(sourceOffset, sourceOffset + tileWidth * 4), row * tileWidth * 4)
      }
      tiles.push({ x, y, width: tileWidth, height: tileHeight, data: bytes })
      payloadBytes += bytes.byteLength
    }
  const encodedBytes = SPARSE_TILE_HEADER_BYTES + tiles.length * SPARSE_TILE_ENTRY_BYTES + payloadBytes
  if (encodedBytes >= raw.byteLength) return { data: raw, encoding: 'raw' }
  const data = new Uint8Array(encodedBytes)
  const view = new DataView(data.buffer)
  view.setUint32(0, SPARSE_TILE_MAGIC, true)
  view.setUint16(4, SPARSE_TILE_SIZE, true)
  view.setUint8(6, format === 'rgba' ? 1 : 2)
  view.setUint32(8, width, true)
  view.setUint32(12, height, true)
  view.setUint32(16, tiles.length, true)
  view.setUint32(20, payloadBytes, true)
  let entryOffset = SPARSE_TILE_HEADER_BYTES
  let dataOffset = SPARSE_TILE_HEADER_BYTES + tiles.length * SPARSE_TILE_ENTRY_BYTES
  for (const tile of tiles) {
    view.setUint32(entryOffset, tile.x, true)
    view.setUint32(entryOffset + 4, tile.y, true)
    view.setUint16(entryOffset + 8, tile.width, true)
    view.setUint16(entryOffset + 10, tile.height, true)
    view.setUint32(entryOffset + 12, dataOffset, true)
    data.set(tile.data, dataOffset)
    entryOffset += SPARSE_TILE_ENTRY_BYTES
    dataOffset += tile.data.byteLength
  }
  return { data, encoding: 'sparse-tiles-v1' }
}

export const encodeRuntimeRasterData = (runtime: RuntimeRasterTiles): EncodedRasterData => {
  const tileColumns = Math.ceil(runtime.width / runtime.tileSize)
  const slots = Array.from(runtime.tileOffsets.entries()).filter((entry) => entry[1] !== 0)
  const entriesEnd = SPARSE_TILE_HEADER_BYTES + slots.length * SPARSE_TILE_ENTRY_BYTES
  const data = new Uint8Array(entriesEnd + runtime.data.byteLength)
  const view = new DataView(data.buffer)
  view.setUint32(0, SPARSE_TILE_MAGIC, true)
  view.setUint16(4, runtime.tileSize, true)
  view.setUint8(6, runtime.format === 'rgba' ? 1 : 2)
  view.setUint32(8, runtime.width, true)
  view.setUint32(12, runtime.height, true)
  view.setUint32(16, slots.length, true)
  view.setUint32(20, runtime.data.byteLength, true)
  let payloadOffset = entriesEnd
  for (let index = 0; index < slots.length; index += 1) {
    const [slot, encodedOffset] = slots[index]
    const tileX = slot % tileColumns
    const tileY = Math.floor(slot / tileColumns)
    const x = tileX * runtime.tileSize
    const y = tileY * runtime.tileSize
    const entryOffset = SPARSE_TILE_HEADER_BYTES + index * SPARSE_TILE_ENTRY_BYTES
    view.setUint32(entryOffset, x, true)
    view.setUint32(entryOffset + 4, y, true)
    const tileWidth = Math.min(runtime.tileSize, runtime.width - x)
    const tileHeight = Math.min(runtime.tileSize, runtime.height - y)
    const tileBytes = tileWidth * tileHeight * 4
    view.setUint16(entryOffset + 8, tileWidth, true)
    view.setUint16(entryOffset + 10, tileHeight, true)
    view.setUint32(entryOffset + 12, payloadOffset, true)
    data.set(runtime.data.subarray(encodedOffset - 1, encodedOffset - 1 + tileBytes), payloadOffset)
    payloadOffset += tileBytes
  }
  return { data, encoding: 'sparse-tiles-v1' }
}

/** Encode an immutable tiled publication without materializing its pixels.
 * Entries follow slot order, so the bytes match the dense sparse collector. */
export const encodeTiledRasterData = (version: TiledRaster): EncodedRasterData => {
  const { width, height, tileSize, format } = version
  const columns = Math.ceil(width / tileSize)
  const tiles: Array<{ x: number; y: number; width: number; height: number; bytes: Uint8Array }> = []
  for (const tile of [...version.tiles()].sort((a, b) => a.index - b.index)) {
    const words = version.copyTile(tile.index)
    if (!words || !words.some(Boolean)) continue
    const x = tile.index % columns * tileSize, y = Math.floor(tile.index / columns) * tileSize
    tiles.push({
      x, y,
      width: Math.min(tileSize, width - x), height: Math.min(tileSize, height - y),
      bytes: new Uint8Array(words.buffer, words.byteOffset, words.byteLength)
    })
  }
  const payloadBytes = tiles.reduce((total, tile) => total + tile.bytes.byteLength, 0)
  const encodedBytes = SPARSE_TILE_HEADER_BYTES + tiles.length * SPARSE_TILE_ENTRY_BYTES + payloadBytes
  if (encodedBytes >= width * height * 4) {
    const data = new Uint8Array(width * height * 4)
    for (const tile of tiles) {
      const rowBytes = tile.width * 4
      for (let row = 0; row < tile.height; row += 1) {
        data.set(tile.bytes.subarray(row * rowBytes, (row + 1) * rowBytes), ((tile.y + row) * width + tile.x) * 4)
      }
    }
    return { data, encoding: 'raw' }
  }
  const data = new Uint8Array(encodedBytes)
  const view = new DataView(data.buffer)
  view.setUint32(0, SPARSE_TILE_MAGIC, true)
  view.setUint16(4, tileSize, true)
  view.setUint8(6, format === 'rgba' ? 1 : 2)
  view.setUint32(8, width, true)
  view.setUint32(12, height, true)
  view.setUint32(16, tiles.length, true)
  view.setUint32(20, payloadBytes, true)
  let entryOffset = SPARSE_TILE_HEADER_BYTES, dataOffset = encodedBytes - payloadBytes
  for (const tile of tiles) {
    view.setUint32(entryOffset, tile.x, true)
    view.setUint32(entryOffset + 4, tile.y, true)
    view.setUint16(entryOffset + 8, tile.width, true)
    view.setUint16(entryOffset + 10, tile.height, true)
    view.setUint32(entryOffset + 12, dataOffset, true)
    data.set(tile.bytes, dataOffset)
    entryOffset += SPARSE_TILE_ENTRY_BYTES
    dataOffset += tile.bytes.byteLength
  }
  return { data, encoding: 'sparse-tiles-v1' }
}
