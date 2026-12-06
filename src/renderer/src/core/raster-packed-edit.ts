import type { RasterLayer } from '@shared/types-layer'
import { markLayerContentChanged } from './document-model'
import { lazyRuntimeRasterForSurface, readSurfacePackedLocal } from './runtime-raster'

/** Storage-local, already normalized words. Never hands a writable view to its caller. */
export interface PackedRasterEdit {
  read(index: number): number
  write(index: number, value: number): void
  fillRow(start: number, length: number, value: number): void
  /** Copy native-format pixels from caller-owned storage. All offsets are in pixels. */
  copyRow(start: number, source: Uint32Array | Uint8ClampedArray, sourceStart: number, count: number): void
}

/** Synchronous legacy backend. Changes are immediately visible to linked cels and
 * history; this is a write boundary, not an abortable transaction. */
export function withPackedRasterEdit<T>(layer: RasterLayer, action: (edit: PackedRasterEdit) => T): T {
  let active = true, writing = false
  let words: Uint32Array | null = null, bytes: Uint8ClampedArray | null = null
  const bind = () => {
    const pixels = layer.pixels
    words = pixels instanceof Uint32Array ? pixels : pixels.byteOffset % 4 === 0
      ? new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4) : null
    bytes = pixels instanceof Uint8ClampedArray ? pixels : null
  }
  if (!lazyRuntimeRasterForSurface(layer)) bind()
  const check = () => { if (!active) throw new Error('Packed raster edit has ended') }
  const beginWrite = () => {
    check()
    if (writing) return
    markLayerContentChanged(layer)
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
        if (indexed !== (source instanceof Uint32Array)) throw new TypeError('Raster patch format mismatch')
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(sourceStart) || !Number.isSafeInteger(count) ||
          start < 0 || start >= layer.width * layer.height || count < 0 || count > layer.width - start % layer.width ||
          sourceStart < 0 || sourceStart + count > source.length / stride) throw new RangeError('Raster patch outside row')
        beginWrite()
        const from = sourceStart * stride, end = from + count * stride
        if (source instanceof Uint32Array) words!.set(source.subarray(from, end), start)
        else bytes!.set(source.subarray(from, end), start * stride)
      }
    })
  } finally { active = false; words = null; bytes = null }
}
