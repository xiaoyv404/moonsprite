import type { ImageBrush } from '@shared/types-brush'
import type { RasterLayer } from '@shared/types-layer'
import { readSurfacePackedRegion } from './runtime-raster'
import { yieldBrowserTask } from './task-yield'

export type RasterSnapshotPiece =
  | { type: 'pixels'; offset: number; words: Uint32Array }
  | { type: 'selection'; offset: number; words: Uint8Array }

type Sender = (piece: RasterSnapshotPiece) => void | Promise<void>

function snapshotCheckpoint(signal: AbortSignal, current: () => boolean) {
  let deadline = performance.now() + 3
  const check = () => {
    if (signal.aborted || !current()) throw new DOMException('Raster snapshot superseded', 'AbortError')
  }
  check()
  return async () => {
    if (performance.now() >= deadline) {
      await yieldBrowserTask()
      deadline = performance.now() + 3
    }
    check()
  }
}

export async function sendGeneralRasterSelection(mask: Uint8Array, send: Sender, signal: AbortSignal, current: () => boolean): Promise<void> {
  const checkpoint = snapshotCheckpoint(signal, current)
  const maxBytes = 262144
  for (let offset = 0; offset < mask.length; offset += maxBytes) {
    await send({ type: 'selection', offset, words: mask.slice(offset, offset + maxBytes) })
    await checkpoint()
  }
}

/** Imported project brushes can be much larger than interactive 64px brushes.
 * Transfer private buffers so postMessage never clones the large image at once. */
export async function transferableStrokeImage(brush: ImageBrush, signal: AbortSignal, current: () => boolean) {
  const transfers: ArrayBuffer[] = []
  const result = { ...brush }
  const checkpoint = snapshotCheckpoint(signal, current)
  for (const key of ['coverage', 'colors', 'paintColors'] as const) {
    const source = brush[key]
    if (!source) continue
    const target = key === 'coverage' ? new Uint8Array(source.length) : new Uint32Array(source.length)
    const step = 262144 / source.BYTES_PER_ELEMENT
    for (let offset = 0; offset < source.length; offset += step) {
      const words = source.subarray(offset, offset + step)
      target.set(words, offset)
      await checkpoint()
    }
    if (key === 'coverage') result.coverage = target as Uint8Array
    else result[key] = target as Uint32Array
    transfers.push(target.buffer)
  }
  return { brush: result, transfers }
}

/** Send owned, contiguous pieces. A transfer must never detach live editor storage. */
export async function sendGeneralRasterSnapshot(layer: RasterLayer, selectionMask: Uint8Array | undefined,
  send: (piece: RasterSnapshotPiece) => void | Promise<void>, signal: AbortSignal, current: () => boolean): Promise<void> {
  const { width, height } = layer
  const maxWords = 65536
  const checkpoint = snapshotCheckpoint(signal, current)
  for (let offset = 0; offset < width * height;) {
    const x = offset % width, y = Math.floor(offset / width)
    const columns = Math.min(maxWords, width - x)
    const rows = columns === width ? Math.min(height - y, Math.floor(maxWords / width)) : 1
    const words = readSurfacePackedRegion(layer, x, y, columns, rows)
    await send({ type: 'pixels', offset, words })
    await checkpoint()
    offset += columns * rows
  }
  if (selectionMask) await sendGeneralRasterSelection(selectionMask, send, signal, current)
}
