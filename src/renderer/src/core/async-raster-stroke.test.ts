import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RgbaLayer } from '@shared/types-layer'
import { createRasterStrokeWorkerEngine } from './raster-stroke-worker-engine'
import { disposeRasterStrokeWorker, startAsyncRasterStroke } from './async-raster-stroke'
import { configureRuntimeDiagnostics, resetRuntimeDiagnosticsForTests, runtimeDiagnosticSnapshot, setRuntimeDiagnosticCollection } from './runtime-diagnostics'
import type { RasterStrokeConfig, RasterStrokeWorkerCommand, RasterStrokeWorkerReply, RasterStrokeWorkerRequest, RasterStrokeWorkerResponse } from './raster-stroke-worker-protocol'

class WorkerPeer {
  static latest: WorkerPeer
  strokeId = 0
  onmessage: ((event: { data: RasterStrokeWorkerReply }) => void) | null = null
  onmessageerror: (() => void) | null = null
  onerror: ((event: { message: string }) => void) | null = null
  requests: RasterStrokeWorkerRequest[] = []
  terminate = vi.fn()
  constructor() { WorkerPeer.latest = this }
  postMessage({ strokeId, request }: RasterStrokeWorkerCommand, transfers: Transferable[]) {
    this.strokeId = strokeId
    this.requests.push(structuredClone(request, { transfer: transfers }))
  }
  send(response: RasterStrokeWorkerResponse, strokeId = this.strokeId) { this.onmessage?.({ data: { strokeId, response } }) }
}
const config: RasterStrokeConfig = { width: 128, height: 96, size: 20, color: { r: 1, g: 2, b: 3, a: 255 }, opacityScale: 1, inkMode: 'simple' }
const layer = (): RgbaLayer => ({ id: 'layer', name: 'Ink', width: 132, height: 98, offsetX: -3, offsetY: -2,
  locked: false, visible: true, blendMode: 'normal', opacity: 1, format: 'rgba', pixels: new Uint8ClampedArray(132 * 98 * 4) })
const onePoint = (index: number) => ({ indices: Uint32Array.of(index), before: Uint32Array.of(0), after: Uint32Array.of(0xff030201), count: 1 })
const options = () => ({ documentId: 'drawing', config, layer: layer(), signal: new AbortController().signal, point: { x: 0, y: 0 }, onPatch: vi.fn() })

describe('raster stroke worker transport', () => {
  beforeEach(() => vi.stubGlobal('Worker', WorkerPeer))
  afterEach(() => {
    disposeRasterStrokeWorker('drawing')
    disposeRasterStrokeWorker('second')
    resetRuntimeDiagnosticsForTests()
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('snapshots only requested tiles, translates offsets and never transfers document storage', async () => {
    const opts = options(), pixels = opts.layer.pixels
    const getter = vi.fn(() => pixels)
    Object.defineProperty(opts.layer, 'pixels', { get: getter })
    const localIndex = (64 + 2) * 132 + 64 + 3
    new Uint32Array(pixels.buffer)[localIndex] = 0xcafe1234
    const stroke = startAsyncRasterStroke(opts), peer = WorkerPeer.latest
    expect(getter).not.toHaveBeenCalled()
    expect(peer.requests).toEqual([{ type: 'begin', config, point: opts.point }])
    const rect = { x: 64, y: 64, width: 64, height: 32 }
    peer.send({ type: 'need-tiles', rects: [rect] })
    const tiles = peer.requests[1]
    if (tiles.type !== 'tiles') throw Error('missing tile response')
    expect(tiles.tiles[0].pixels.length).toBe(64 * 32)
    expect(tiles.tiles[0].pixels[0]).toBe(0xcafe1234)
    expect(pixels.buffer.byteLength).toBe(132 * 98 * 4)
    const dirtyRect = { ...rect, width: 1, height: 1 }, points = onePoint(64 * 128 + 64)
    peer.send({ type: 'patch', points, dirtyRect })
    expect(opts.onPatch).toHaveBeenCalledWith(expect.objectContaining({ indices: Uint32Array.of(localIndex) }), dirtyRect)
    expect(peer.requests.at(-1)).toEqual({ type: 'patch-ack' })
    peer.send({ type: 'ready' })
    const done = stroke.finish()
    expect(peer.requests.at(-1)).toEqual({ type: 'finish' })
    peer.send({ type: 'finished' })
    await done
    expect(peer.terminate).not.toHaveBeenCalled()
  })

  it('completes a retraced multi-tile stroke through the worker engine with independent transfers', async () => {
    class EnginePeer extends WorkerPeer {
      handle = createRasterStrokeWorkerEngine()
      override postMessage(request: RasterStrokeWorkerCommand, transfers: Transferable[]) {
        super.postMessage(request, transfers)
        const received = this.requests.at(-1)!
        queueMicrotask(() => {
          const reply = this.handle(received)
          if (reply) this.send(structuredClone(reply))
        })
      }
    }
    vi.stubGlobal('Worker', EnginePeer)
    const opts = options(), words = new Uint32Array(opts.layer.pixels.buffer), start = { x: 3, y: 32 }, end = { x: 112, y: 32 }
    const touched = new Set<number>()
    const stroke = startAsyncRasterStroke({ ...opts, point: start, onPatch(points) {
      for (let i = 0; i < points.count; i++) {
        const index = points.indices[i]
        expect(touched.has(index)).toBe(false)
        expect(points.before[i]).toBe(words[index])
        touched.add(index)
        words[index] = points.after[i]
      }
    } })
    stroke.append([end, start])
    await stroke.finish()
    const centerRow = (start.y - opts.layer.offsetY) * opts.layer.width
    expect(words.slice(centerRow + start.x + 3, centerRow + end.x + 4).every(word => word === 0xff030201)).toBe(true)
    expect(words[centerRow]).toBe(0)
    expect(WorkerPeer.latest.terminate).not.toHaveBeenCalled()
  })

  it('reuses one worker across successful strokes and ignores an older stroke reply', async () => {
    vi.useFakeTimers()
    const first = startAsyncRasterStroke(options()), peer = WorkerPeer.latest, firstId = peer.strokeId
    first.finish()
    peer.send({ type: 'ready' })
    peer.send({ type: 'finished' })
    await first.done
    vi.advanceTimersByTime(29_000)
    const opts = options(), second = startAsyncRasterStroke(opts)
    expect(WorkerPeer.latest).toBe(peer)
    expect(peer.strokeId).not.toBe(firstId)
    vi.advanceTimersByTime(30_000)
    expect(peer.terminate).not.toHaveBeenCalled()
    peer.send({ type: 'patch', points: onePoint(0), dirtyRect: { x: 0, y: 0, width: 1, height: 1 } }, firstId)
    expect(opts.onPatch).not.toHaveBeenCalled()
    second.finish()
    peer.send({ type: 'ready' })
    peer.send({ type: 'finished' })
    await second.done
    vi.advanceTimersByTime(30_000)
    expect(peer.terminate).toHaveBeenCalledOnce()
    const third = startAsyncRasterStroke(options())
    expect(WorkerPeer.latest).not.toBe(peer)
    third.cancel()
    await expect(third.done).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('isolates documents and releases active and idle workers when a document closes', async () => {
    const first = startAsyncRasterStroke(options()), firstPeer = WorkerPeer.latest
    const second = startAsyncRasterStroke({ ...options(), documentId: 'second' }), secondPeer = WorkerPeer.latest
    expect(firstPeer).not.toBe(secondPeer)
    expect(() => startAsyncRasterStroke(options())).toThrow(/active/)
    disposeRasterStrokeWorker('drawing')
    await expect(first.done).rejects.toMatchObject({ name: 'AbortError' })
    expect(firstPeer.terminate).toHaveBeenCalledOnce()
    second.finish()
    secondPeer.send({ type: 'ready' })
    secondPeer.send({ type: 'finished' })
    await second.done
    expect(secondPeer.terminate).not.toHaveBeenCalled()
    disposeRasterStrokeWorker('second')
    expect(secondPeer.terminate).toHaveBeenCalledOnce()
  })

  it('discards a failed idle worker and permits a fresh stroke', async () => {
    const first = startAsyncRasterStroke(options()), firstPeer = WorkerPeer.latest
    first.finish()
    firstPeer.send({ type: 'ready' })
    firstPeer.send({ type: 'finished' })
    await first.done
    firstPeer.onerror!({ message: 'idle worker failure' })
    const next = startAsyncRasterStroke(options())
    expect(WorkerPeer.latest).not.toBe(firstPeer)
    expect(firstPeer.terminate).toHaveBeenCalledOnce()
    next.cancel()
    await expect(next.done).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('transfers cropped mask tiles at canvas edges without cloning the selection at begin', async () => {
    const mask = Uint8Array.from({ length: 60 * 3 }, (_, i) => Number(i % 3 === 0))
    const selection = { x: 62, y: 63, width: 60, height: 3, mask }
    const stroke = startAsyncRasterStroke({ ...options(), config: { ...config, selection, maskedSelection: true }, selectionMask: mask })
    const peer = WorkerPeer.latest, begin = peer.requests[0]
    if (begin.type !== 'begin') throw Error('missing begin')
    expect(begin.config.selection).toEqual({ x: 62, y: 63, width: 60, height: 3 })
    const rects = [{ x: 0, y: 0, width: 64, height: 64 }, { x: 64, y: 64, width: 64, height: 32 }]
    peer.send({ type: 'need-tiles', rects })
    const tiles = peer.requests[1]
    if (tiles.type !== 'tiles') throw Error('missing tiles')
    for (const tile of tiles.tiles) {
      const expected = new Uint8Array(tile.width * tile.height)
      for (let i = 0; i < expected.length; i++) {
        const x = tile.x + i % tile.width - selection.x, y = tile.y + Math.floor(i / tile.width) - selection.y
        if (x >= 0 && y >= 0 && x < selection.width && y < selection.height) expected[i] = mask[y * selection.width + x]
      }
      expect(Array.from(tile.selectionMask!)).toEqual(Array.from(expected))
    }
    expect(mask.buffer.byteLength).toBe(180)
    stroke.cancel()
    await expect(stroke.done).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('reports wall latency separately from the slowest publication when diagnostics are active', async () => {
    configureRuntimeDiagnostics(() => {})
    let now = 10
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const opts = options()
    const stroke = startAsyncRasterStroke({ ...opts, onPatch: () => { now += 4 } }), peer = WorkerPeer.latest
    stroke.append([{ x: 3, y: 3 }, { x: 4, y: 3 }])
    now = 30
    peer.send({ type: 'patch', points: onePoint(0), dirtyRect: { x: 0, y: 0, width: 1, height: 1 } })
    now = 60
    stroke.finish()
    stroke.append([{ x: 9, y: 9 }])
    now = 75
    stroke.finish()
    peer.send({ type: 'ready' })
    peer.send({ type: 'ready' })
    now = 90
    peer.send({ type: 'finished' })
    await stroke.done
    expect(runtimeDiagnosticSnapshot()).toEqual([expect.objectContaining({ kind: 'operation-end', name: 'canvas.raster-stroke.worker.uniform', detail: {
      documentId: 'drawing', layerId: 'layer', size: 20, inkMode: 'simple', outcome: 'ok', timing: 'async-wall',
      sampleCount: 3, patchCount: 1, durationMs: 80, firstPatchMs: 20, maxPublicationMs: 4, releaseToDoneMs: 30,
      // Released 50 ms after the stroke began; the patch reached the main thread 20 ms after its input.
      heldMs: 50, inputLagSamples: 1, inputLagP50Ms: 20, inputLagMaxMs: 20
    } })])
  })

  it('reports growing input lag when patches trail a backlog of input', async () => {
    configureRuntimeDiagnostics(() => {})
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const stroke = startAsyncRasterStroke(options()), peer = WorkerPeer.latest
    // The worker announces the initial stamp before the transport sends any move.
    peer.send({ type: 'ready' })
    // Three input batches arrive 10 ms apart, but the worker answers each one 40 ms late.
    const batches = [3, 4, 5]
    for (const [index, x] of batches.entries()) {
      now = 100 + index * 10
      stroke.append([{ x, y: 3 }])
      now += 40
      peer.send({ type: 'patch', points: onePoint(index), dirtyRect: { x: index, y: 0, width: 1, height: 1 } })
      // The transport acknowledges the patch itself; ready ends the round.
      now += 1
      peer.send({ type: 'ready' })
    }
    now += 10
    stroke.finish()
    peer.send({ type: 'finished' })
    await stroke.done
    const { detail } = runtimeDiagnosticSnapshot().at(-1)!
    // Every patch reached the main thread 40 ms after the batch that produced it.
    expect(detail).toMatchObject({ inputLagSamples: 3, inputLagP50Ms: 40, inputLagMaxMs: 40 })
  })

  it.each(['error', 'canceled'])('reports a %s stroke before its first patch or pointer release', async outcome => {
    configureRuntimeDiagnostics(() => {})
    const stroke = startAsyncRasterStroke(options())
    if (outcome === 'error') WorkerPeer.latest.onerror!({ message: 'worker failure' })
    else stroke.cancel()
    await expect(stroke.done).rejects.toThrow()
    expect(runtimeDiagnosticSnapshot().at(-1)?.detail).toMatchObject({ outcome, sampleCount: 1, patchCount: 0,
      firstPatchMs: null, releaseToDoneMs: null, maxPublicationMs: 0 })
  })

  it('skips diagnostic clocks when collection is inactive and honors disabling a running stroke', async () => {
    const clock = vi.spyOn(performance, 'now')
    const stroke = startAsyncRasterStroke(options())
    stroke.finish()
    WorkerPeer.latest.send({ type: 'ready' })
    WorkerPeer.latest.send({ type: 'finished' })
    await stroke.done
    expect(clock).not.toHaveBeenCalled()
    configureRuntimeDiagnostics(() => {})
    const next = startAsyncRasterStroke(options())
    setRuntimeDiagnosticCollection(false)
    setRuntimeDiagnosticCollection(true)
    next.cancel()
    await expect(next.done).rejects.toThrow()
    expect(runtimeDiagnosticSnapshot()).toEqual([])
  })

  it('preserves sample order with bounded batches and waits for all queued moves before finish', async () => {
    const stroke = startAsyncRasterStroke(options()), peer = WorkerPeer.latest
    const points = Array.from({ length: 150 }, (_, i) => ({ x: i % 128, y: i % 96 }))
    stroke.append(points)
    const done = stroke.finish()
    stroke.append([{ x: 42, y: 42 }])
    expect(peer.requests.length).toBe(1)
    for (let i = 0; i < 4; i++) peer.send({ type: 'ready' })
    expect(peer.requests.map(r => r.type)).toEqual(['begin', 'move', 'move', 'move', 'finish'])
    const batches = peer.requests.flatMap(r => r.type === 'move' ? [r.points] : [])
    expect(batches.every(p => p.length <= 64)).toBe(true)
    expect(batches.flat()).toEqual(points)
    peer.send({ type: 'finished' })
    await done
  })

  it('cancels during a patch callback without acknowledging or advancing the worker', async () => {
    const opts = options(), controller = new AbortController()
    const stroke = startAsyncRasterStroke({ ...opts, signal: controller.signal, onPatch: () => controller.abort() })
    const peer = WorkerPeer.latest
    peer.send({ type: 'patch', points: onePoint(0), dirtyRect: { x: 0, y: 0, width: 1, height: 1 } })
    await expect(stroke.done).rejects.toMatchObject({ name: 'AbortError' })
    expect(peer.requests.map(r => r.type)).toEqual(['begin'])
  })

  it('rejects an already cancelled or non-covering target before creating the worker', () => {
    const constructor = vi.fn()
    vi.stubGlobal('Worker', constructor)
    expect(() => startAsyncRasterStroke({ ...options(), signal: AbortSignal.abort() })).toThrow(/cancelled/)
    const opts = options()
    opts.layer.offsetX = 1
    expect(() => startAsyncRasterStroke(opts)).toThrow(/covering/)
    expect(constructor).not.toHaveBeenCalled()
  })

  it.each(['abort', 'cancel', 'error', 'messageerror', 'post', 'patch', 'geometry', 'unexpected', 'repeatTile'])('settles and discards stale replies on %s', async mode => {
    const opts = options(), controller = new AbortController()
    const stroke = startAsyncRasterStroke({ ...opts, signal: controller.signal }), peer = WorkerPeer.latest
    const late = peer.onmessage!, rect = { x: 0, y: 0, width: 64, height: 64 }
    stroke.finish()
    switch (mode) {
      case 'abort': controller.abort(); break
      case 'cancel': stroke.cancel(); break
      case 'error': peer.onerror!({ message: 'worker failure' }); break
      case 'messageerror': peer.onmessageerror!(); break
      case 'post': peer.postMessage = () => { throw Error('transfer failure') }; peer.send({ type: 'ready' }); break
      case 'patch': opts.onPatch.mockImplementation(() => { throw Error('patch failure') }); peer.send({ type: 'patch', points: onePoint(0), dirtyRect: rect }); break
      case 'geometry': peer.send({ type: 'need-tiles', rects: [{ ...rect, width: 128 }] }); break
      case 'unexpected': peer.send({ type: 'finished' }); break
      case 'repeatTile': for (let i = 0; i < 2; i++) peer.send({ type: 'need-tiles', rects: [rect] }); break
    }
    if (mode === 'abort' || mode === 'cancel') await expect(stroke.done).rejects.toMatchObject({ name: 'AbortError' })
    else await expect(stroke.done).rejects.toThrow(/failure|decoded|Invalid/)
    const requests = peer.requests.length, patches = opts.onPatch.mock.calls.length
    late({ data: { strokeId: peer.strokeId, response: { type: 'patch', points: onePoint(1), dirtyRect: rect } } })
    stroke.cancel()
    expect(opts.onPatch).toHaveBeenCalledTimes(patches)
    expect(peer.requests).toHaveLength(requests)
    expect(peer.terminate).toHaveBeenCalledOnce()
  })
})
