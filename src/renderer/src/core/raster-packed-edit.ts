import type { AnimationCelSurface } from '@shared/types-animation'
import { markRasterStorageContentChanged, markRasterSurfaceContentChanged } from './document-model'
import { editTiledSurface, publishedRaster } from './raster-storage/surface'
import { lazyRuntimeRasterForSurface, readSurfacePackedLocal } from './runtime-raster'

/** Storage-local, already normalized words. Never hands a writable view to its caller. */
export interface PackedRasterEdit {
  read(index: number): number
  write(index: number, value: number): void
  fillRow(start: number, length: number, value: number): void
  /** Copy native-format pixels from caller-owned storage. All offsets are in pixels. */
  copyRow(start: number, source: Uint32Array | Uint8ClampedArray, sourceStart: number, count: number): void
  /** Legacy journal offsets are bytes relative to the target view, not its buffer. */
  copyBytes(offset: number, source: Uint8Array): void
}

/** Adopt a caller-owned view. Geometry may be restored by an adjacent journal patch. */
export function replaceRasterPixels(surface: AnimationCelSurface, pixels: unknown): void {
  // Reopened journals and structured clones need not share this realm's constructors.
  const tag = ArrayBuffer.isView(pixels) ? Object.prototype.toString.call(pixels) : ''
  if (surface.format === 'rgba' && tag === '[object Uint8ClampedArray]') surface.pixels = pixels as Uint8ClampedArray
  else if (surface.format === 'indexed' && tag === '[object Uint32Array]') surface.pixels = pixels as Uint32Array
  else throw new TypeError('Raster replacement format mismatch')
  delete surface.runtimeRaster
}

/** Synchronous legacy backend. Changes are immediately visible to linked cels and
 * history; this is a write boundary, not an abortable transaction. */
export function withPackedRasterEdit<T>(layer: AnimationCelSurface, action: (edit: PackedRasterEdit) => T): T {
  let active = true, writing = false
  let words: Uint32Array | null = null, bytes: Uint8ClampedArray | null = null
  const bind = () => {
    bytes = layer.format === 'rgba' ? layer.pixels : null
    words = layer.format === 'indexed' ? layer.pixels : bytes && bytes.byteOffset % 4 === 0
      ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4) : null
  }
  if (!lazyRuntimeRasterForSurface(layer)) bind()
  const check = () => { if (!active) throw new Error('Packed raster edit has ended') }
  const beginWrite = () => {
    check()
    if (writing) return
    markRasterSurfaceContentChanged(layer)
    bind() // A backend may detach on first write: do not reuse the read view.
    writing = true
  }
  const writeBytes = (index: number, value: number) => {
    const offset = index * 4
    bytes![offset] = value & 255; bytes![offset + 1] = (value >>> 8) & 255
    bytes![offset + 2] = (value >>> 16) & 255; bytes![offset + 3] = value >>> 24
  }
  try {
    return action({
      read(index) {
        check()
        if (words) return words[index]
        if (!bytes) return readSurfacePackedLocal(layer, index % layer.width, Math.floor(index / layer.width))
        const i = index * 4
        return (bytes[i] | bytes[i + 1] << 8 | bytes[i + 2] << 16 | bytes[i + 3] << 24) >>> 0
      },
      write(index, value) {
        beginWrite()
        if (words) words[index] = value
        else writeBytes(index, value)
      },
      fillRow(start, length, value) {
        check()
        const count = Math.min(length, layer.width - start % layer.width)
        if (count <= 0 || start < 0 || start >= layer.width * layer.height) return
        beginWrite()
        if (words) words.fill(value, start, start + count)
        else for (let i = start; i < start + count; i++) writeBytes(i, value)
      },
      copyRow(start, source, sourceStart, count) {
        check()
        if (count === 0) return
        const indexed = layer.format === 'indexed', stride = indexed ? 1 : 4
        if (source.BYTES_PER_ELEMENT !== (indexed ? 4 : 1)) throw new TypeError('Raster patch format mismatch')
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(sourceStart) || !Number.isSafeInteger(count) ||
          start < 0 || start >= layer.width * layer.height || count < 0 || count > layer.width - start % layer.width ||
          sourceStart < 0 || sourceStart + count > source.length / stride) throw new RangeError('Raster patch outside row')
        beginWrite()
        const from = sourceStart * stride, end = from + count * stride
        if (indexed) words!.set(source.subarray(from, end), start)
        else bytes!.set(source.subarray(from, end), start * stride)
      },
      copyBytes(offset, source) {
        check()
        if (!Number.isSafeInteger(offset) || offset < 0 || !ArrayBuffer.isView(source) || source.BYTES_PER_ELEMENT !== 1 || offset + source.length > layer.pixels.byteLength) throw new RangeError('Raster byte patch outside storage')
        if (!source.length) return
        beginWrite()
        const target = bytes ?? words!
        new Uint8Array(target.buffer, target.byteOffset, target.byteLength).set(source, offset)
      }
    })
  } finally { active = false; words = null; bytes = null }
}

/** Point-only admission for migrated tools. A tiled owner publishes once per
 * synchronous operation; other tools retain the legacy mutable-view fallback. */
export function withPackedRasterPointEdit<T>(layer: AnimationCelSurface, action: (edit: Pick<PackedRasterEdit, 'read' | 'write'>) => T): T {
  const version = publishedRaster(layer)
  if (!version) return withPackedRasterEdit(layer, action)
  return editTiledSurface(layer, draft => action({
    read: index => draft.read(index % version.width, Math.floor(index / version.width)),
    write: (index, value) => draft.write(index % version.width, Math.floor(index / version.width), value)
  }), markRasterStorageContentChanged)
}

/** Journal offsets are storage-local *bytes*. Preserve channels outside the
 * patch, including the ends of unaligned runs and preceding overlapping runs. */
export function withRasterByteEdit<T>(surface: AnimationCelSurface, action: (edit: Pick<PackedRasterEdit, 'copyBytes'>) => T): T {
  const v = publishedRaster(surface)
  if (!v) return withPackedRasterEdit(surface, action)
  return editTiledSurface(surface, draft => action({ copyBytes(offset, bytes) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !ArrayBuffer.isView(bytes) || bytes.BYTES_PER_ELEMENT !== 1 || offset + bytes.length > v.width * v.height * 4) throw new RangeError('Raster byte patch outside storage')
    for (let i = 0; i < bytes.length;) {
      const address = offset + i, pixel = Math.floor(address / 4), x = pixel % v.width, y = Math.floor(pixel / v.width)
      const lane = address % 4, count = Math.min(4 - lane, bytes.length - i)
      let word = count === 4 ? 0 : draft.read(x, y)
      for (let j = 0; j < count; j++) {
        const shift = (lane + j) * 8
        word = (word & ~(255 << shift)) | bytes[i++] << shift
      }
      draft.write(x, y, word)
    }
  } }), markRasterStorageContentChanged)
}

/** History row patches are normalized native-format pixels, unlike byte
 * journal deltas. Publish the complete mixed replay in one transaction. */
export function withRasterHistoryEdit<T>(layer: AnimationCelSurface, action: (edit: Pick<PackedRasterEdit, 'write' | 'fillRow' | 'copyRow'>) => T): T {
  const version = publishedRaster(layer)
  if (!version) return withPackedRasterEdit(layer, action)
  const { width } = version
  return editTiledSurface(layer, draft => action({
    write: (index, value) => draft.write(index % width, Math.floor(index / width), value),
    fillRow: (start, length, value) => draft.fillRow(start % width, Math.floor(start / width), Math.min(length, width - start % width), value),
    copyRow: (start, pixels, offset, count) => {
      const words = pixels.BYTES_PER_ELEMENT === 4 ? pixels as Uint32Array : new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4)
      draft.copyRow(start % width, Math.floor(start / width), words, offset, count)
    }
  }), markRasterStorageContentChanged)
}
