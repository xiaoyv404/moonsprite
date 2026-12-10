import type { RasterLayer } from '@shared/types-layer'
import type { SelectionRect } from '@shared/types-selection'
import type { PixelEditPoints } from './history'
import {
  RASTER_STROKE_TILE_SIZE as tileSize, RASTER_STROKE_TILE_BATCH,
  type RasterStrokeConfig, type RasterStrokePoint, type RasterStrokeTile, type RasterStrokeWorkerRequest, type RasterStrokeWorkerCommand, type RasterStrokeWorkerReply
} from './raster-stroke-worker-protocol'
import { onRuntimeDiagnosticsDisabled, recordRuntimeDiagnostic, runtimeDiagnosticsActive } from './runtime-diagnostics'
import { readSurfacePackedRegion } from './runtime-raster'
import { acquireRasterStrokeWorker } from './async-raster-stroke-worker'
export { disposeRasterStrokeWorker } from './async-raster-stroke-worker'

export interface AsyncRasterStroke {
  append(points: readonly RasterStrokePoint[]): void
  finish(): Promise<void>
  cancel(): void
  readonly done: Promise<void>
}

interface StrokeOptions {
  documentId: string
  selectionMask?: Uint8Array
  config: RasterStrokeConfig
  point: RasterStrokePoint
  layer: RasterLayer
  signal: AbortSignal
  /** Indices are layer-local. The dirty rectangle is in document coordinates. */
  onPatch(points: PixelEditPoints, dirtyRect: SelectionRect): void
}

const cancelled = () => new DOMException('Raster stroke cancelled', 'AbortError')
const invalidReply = () => new Error('Invalid raster stroke worker reply')
const moveBatchSize = 64

// Rounded, sorted summary of how far published ink trailed the input that produced it.
export function summarizeInputLag(samples: number[]) {
  if (!samples.length) return { inputLagSamples: 0, inputLagP50Ms: null, inputLagMaxMs: null }
  const sorted = [...samples].sort((a, b) => a - b)
  const round = (value: number) => Math.round(value * 10) / 10
  return { inputLagSamples: samples.length, inputLagP50Ms: round(sorted[Math.floor(sorted.length / 2)]), inputLagMaxMs: round(sorted[sorted.length - 1]) }
}

/** The document command queue owns the layer from begin through commit/rollback.
 * The worker retains each requested tile, so a new tile always sees its pre-stroke
 * contents even while previous patches are visible on the main thread. */
export function startAsyncRasterStroke(options: StrokeOptions): AsyncRasterStroke {
  if (!runtimeDiagnosticsActive()) return startStroke(options)
  const startedAt = performance.now()
  const timing = { sampleCount: 1, patchCount: 0, firstPatchAt: null as number | null, maxPublicationMs: 0, releasedAt: null as number | null,
    heldMs: null as number | null, inputLagMs: [] as number[] }
  // Patches arrive in input order, so each one pairs with the oldest unpaired batch.
  // The difference is how far the visible ink trails the pointer sample that produced it.
  const inputAt: number[] = []
  let enabled = true
  const unregister = onRuntimeDiagnosticsDisabled(() => { enabled = false })
  const report = (outcome: 'ok' | 'error' | 'canceled') => {
    unregister()
    if (!enabled || !runtimeDiagnosticsActive()) return
    const now = performance.now()
    recordRuntimeDiagnostic('operation-end', 'canvas.raster-stroke.worker.uniform', {
      documentId: options.documentId, layerId: options.layer.id, inkMode: options.config.inkMode, size: options.config.size,
      outcome, timing: 'async-wall', sampleCount: timing.sampleCount, patchCount: timing.patchCount,
      durationMs: now - startedAt, firstPatchMs: timing.firstPatchAt === null ? null : timing.firstPatchAt - startedAt,
      maxPublicationMs: timing.maxPublicationMs, releaseToDoneMs: timing.releasedAt === null ? null : now - timing.releasedAt,
      // How long the pointer was held, and how far published ink trailed its input.
      heldMs: timing.heldMs === null ? null : Math.round(timing.heldMs), ...summarizeInputLag(timing.inputLagMs)
    })
  }
  const failure = (error: unknown) => report(error instanceof DOMException && error.name === 'AbortError' ? 'canceled' : 'error')
  try {
    const stroke = startStroke({ ...options, onPatch(points, rect) {
      if (!enabled) return options.onPatch(points, rect)
      const start = performance.now()
      timing.firstPatchAt ??= start
      timing.patchCount++
      const input = inputAt.shift()
      if (input !== undefined) timing.inputLagMs.push(start - input)
      try { options.onPatch(points, rect) } finally { timing.maxPublicationMs = Math.max(timing.maxPublicationMs, performance.now() - start) }
    } })
    // Completion runs after a reentrant cancellation inside onPatch, allowing
    // the last synchronous publication measurement to be included.
    let closed = false
    void stroke.done.then(() => { closed = true; report('ok') }, error => { closed = true; failure(error) })
    return {
      done: stroke.done,
      append(points) {
        if (enabled && !closed && timing.releasedAt === null) { timing.sampleCount += points.length; inputAt.push(performance.now()) }
        stroke.append(points)
      },
      finish() {
        if (enabled && !closed && timing.releasedAt === null) { timing.releasedAt = performance.now(); timing.heldMs = timing.releasedAt - startedAt }
        return stroke.finish()
      },
      cancel: stroke.cancel
    }
  } catch (error) { failure(error); throw error }
}

function startStroke({ documentId, config, selectionMask, point, layer, signal, onPatch }: StrokeOptions): AsyncRasterStroke {
  if (signal.aborted) throw cancelled()
  if (typeof Worker === 'undefined') throw new Error('Web Workers are unavailable')
  const { width, height } = config
  const { offsetX, offsetY, width: stride, height: rows } = layer
  if (layer.format !== 'rgba' || ![width, height, offsetX, offsetY, stride, rows].every(Number.isSafeInteger) ||
    width <= 0 || height <= 0 || offsetX > 0 || offsetY > 0 || offsetX + stride < width || offsetY + rows < height || stride * rows > 2 ** 32) {
    throw new RangeError('Raster stroke requires an RGBA layer covering the canvas')
  }
  const selection = config.selection
  if (config.maskedSelection && (!selection || !selectionMask || selectionMask.length !== selection.width * selection.height)) {
    throw new RangeError('Raster stroke selection mask has invalid dimensions')
  }
  let resolve!: () => void, reject!: (reason: unknown) => void
  const done = new Promise<void>((yes, no) => { resolve = yes; reject = no })
  let phase: 'painting' | 'ready' | 'finishing' | 'closed' = 'painting'
  let finishing = false
  let pending: RasterStrokePoint[] = [], head = 0
  const sentTiles = new Set<number>()
  const close = (reusable: boolean): void => {
    phase = 'closed'
    signal.removeEventListener('abort', cancel)
    pending = []
    sentTiles.clear()
    lease.release(reusable)
  }
  const fail = (error: unknown): void => {
    if (phase === 'closed') return
    close(false)
    reject(error)
  }
  const cancel = (): void => fail(cancelled())
  const lease = acquireRasterStrokeWorker(documentId, cancel)
  const { worker, strokeId } = lease
  // A selection object can structurally satisfy SelectionRect while retaining a
  // full mask. Copy only the scalar bounds into the structured-cloned command.
  const wireConfig = selection ? { ...config, selection: { x: selection.x, y: selection.y, width: selection.width, height: selection.height } } : config
  const post = (request: RasterStrokeWorkerRequest, transfers: Transferable[] = []): void => {
    if (phase === 'closed') return
    try { worker.postMessage({ strokeId, request } satisfies RasterStrokeWorkerCommand, transfers) } catch (error) { fail(error) }
  }
  const flush = (): void => {
    if (phase !== 'ready') return
    if (head < pending.length) {
      const points = pending.slice(head, head + moveBatchSize)
      head += points.length
      if (head === pending.length || (head >= 1024 && head * 2 >= pending.length)) {
        pending = pending.slice(head)
        head = 0
      }
      phase = 'painting'
      post({ type: 'move', points })
    } else if (finishing) {
      phase = 'finishing'
      post({ type: 'finish' })
    }
  }
  const validRect = ({ x, y, width: w, height: h }: SelectionRect): boolean =>
    [x, y, w, h].every(Number.isSafeInteger) && x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width && y + h <= height
  worker.onmessage = ({ data: reply }: MessageEvent<RasterStrokeWorkerReply>) => {
    if (phase === 'closed') return
    try {
      if (!Number.isSafeInteger(reply?.strokeId)) throw invalidReply()
      if (reply.strokeId !== strokeId) return
      const data = reply.response
      if (data.type === 'error') throw new Error(data.message)
      if (data.type === 'finished' && phase === 'finishing') { close(true); resolve(); return }
      if (phase !== 'painting') throw invalidReply()
      switch (data.type) {
        case 'ready':
          phase = 'ready'
          flush()
          break
        case 'need-tiles': {
          if (!Array.isArray(data.rects) || !data.rects.length || data.rects.length > RASTER_STROKE_TILE_BATCH) throw invalidReply()
          const transfers: Transferable[] = []
          const tiles = data.rects.map((rect): RasterStrokeTile => {
            const key = rect.y * width + rect.x
            if (!validRect(rect) || rect.x % tileSize || rect.y % tileSize || rect.width !== Math.min(width - rect.x, tileSize) ||
              rect.height !== Math.min(height - rect.y, tileSize) || sentTiles.has(key)) throw invalidReply()
            sentTiles.add(key)
            const pixels = readSurfacePackedRegion(layer, rect.x - offsetX, rect.y - offsetY, rect.width, rect.height)
            transfers.push(pixels.buffer as ArrayBuffer)
            if (!config.maskedSelection || !selection || !selectionMask) return { ...rect, pixels }
            const mask = new Uint8Array(rect.width * rect.height)
            const left = Math.max(rect.x, selection.x), right = Math.min(rect.x + rect.width, selection.x + selection.width)
            if (right > left) for (let y = Math.max(rect.y, selection.y); y < Math.min(rect.y + rect.height, selection.y + selection.height); y++) {
              const start = (y - selection.y) * selection.width + left - selection.x
              mask.set(selectionMask.subarray(start, start + right - left), (y - rect.y) * rect.width + left - rect.x)
            }
            transfers.push(mask.buffer)
            return { ...rect, pixels, selectionMask: mask }
          })
          post({ type: 'tiles', tiles }, transfers)
          break
        }
        case 'patch': {
          const { points, dirtyRect } = data
          if (!validRect(dirtyRect) || dirtyRect.width > tileSize || dirtyRect.height > tileSize ||
            !Number.isInteger(points.count) || points.count <= 0 || points.count > dirtyRect.width * dirtyRect.height ||
            ![points.indices, points.before, points.after].every(words => ArrayBuffer.isView(words) &&
              Object.prototype.toString.call(words) === '[object Uint32Array]' && words.length >= points.count && words.length <= tileSize * tileSize)) throw invalidReply()
          for (let i = 0; i < points.count; i++) {
            const index = points.indices[i], x = index % width, y = Math.floor(index / width)
            if (x < dirtyRect.x || y < dirtyRect.y || x >= dirtyRect.x + dirtyRect.width || y >= dirtyRect.y + dirtyRect.height) throw invalidReply()
            points.indices[i] = (y - offsetY) * stride + x - offsetX
          }
          onPatch(points, dirtyRect)
          post({ type: 'patch-ack' })
          break
        }
        default: throw invalidReply()
      }
    } catch (error) { fail(error) }
  }
  worker.onerror = event => fail(new Error(event.message || 'Raster stroke worker failed'))
  worker.onmessageerror = () => fail(new Error('Raster stroke worker message could not be decoded'))
  signal.addEventListener('abort', cancel, { once: true })
  post({ type: 'begin', config: wireConfig, point })
  return {
    done,
    append(points) {
      if (finishing || phase === 'closed') return
      for (const { x, y } of points) pending.push({ x, y })
      flush()
    },
    finish() { finishing = true; flush(); return done },
    cancel
  }
}
