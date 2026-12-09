import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useCanvasInteractionCancel } from './useCanvasInteractionCancel'
import { loadEditorPreferences } from '@/core/file-preferences'
import { CanvasInputState } from '@/core/canvas-input-controller'
import { createDocument, readLayerPacked, writeLayerColor } from '@/core/document-model'
import { installRuntimeRaster } from '@/core/runtime-raster'
import { pendingRasterEditsDone } from '@/core/pending-solid-fill'
import { createRasterStrokeWorkerEngine } from '@/core/raster-stroke-worker-engine'
import type { RasterStrokeWorkerCommand, RasterStrokeWorkerReply } from '@/core/raster-stroke-worker-protocol'
import { useWorkspace } from '@/store/workspace'
import { createCanvasRasterStart } from './canvas-raster-start'
import { createStrokeCanvasInput } from './canvas-input-stroke'
import type { GeneralStrokeRequest, GeneralStrokeReply } from './canvas-general-raster-worker-protocol'
import { GeneralRasterStrokeEngine } from './canvas-general-raster-worker-engine'
import { canvasRasterWorkerFor } from './canvas-raster-worker'
import type { LineAnchorHistory } from './canvas-stage-helpers'

vi.mock('@/platform/usage-statistics', async original => ({ ...await original<typeof import('@/platform/usage-statistics')>(), recordUsageDrawingActivity: vi.fn() }))

class TestWorker {
  static latest: TestWorker | undefined
  onmessage?: (event: { data: RasterStrokeWorkerReply }) => void
  onerror?: (event: { message: string }) => void
  handle = createRasterStrokeWorkerEngine()
  pending: RasterStrokeWorkerCommand[] = []
  terminate = vi.fn()
  constructor() { TestWorker.latest = this }
  postMessage(request: RasterStrokeWorkerCommand) { this.pending.push(structuredClone(request)) }
  drain() {
    while (this.pending.length) {
      const { strokeId, request } = this.pending.shift()!
      if (request.type === 'begin') this.handle = createRasterStrokeWorkerEngine()
      const response = this.handle(request)
      if (response) this.onmessage?.({ data: { strokeId, response } })
    }
  }
}

beforeEach(() => { vi.stubGlobal('Worker', TestWorker); TestWorker.latest = undefined })
afterEach(() => { vi.unstubAllGlobals(); useWorkspace.setState({ sessions: [], activeId: null }) })

function setup() {
  const doc = createDocument('stroke', 160, 100, 'rgba', false), layer = doc.layers[0]
  useWorkspace.getState().addSession(doc)
  const session = useWorkspace.getState().sessions[0]
  Object.assign(session, { tool: 'pencil', inkMode: 'simple', brushShape: 'round', brushSize: 1, perfectPixels: false })
  const inputRef = { current: new CanvasInputState() }, lineAnchorHistoryRef = { current: null as LineAnchorHistory | null }
  const rect = vi.fn(), segment = vi.fn(), scheduleDraw = vi.fn()
  const geometry = (x: number, y: number) => ({ local: { x, y }, repeated: { x, y }, offset: { x: 0, y: 0 } })
  const start = createCanvasRasterStart({ canvasPreferences: loadEditorPreferences(), tileRepeatPointAt: (x, y) => ({ x, y }), isoGridSnapActive: false,
    repeatedDocumentPointsAt: geometry, snapToIsoGrid: p => p, gridSnapActive: false, snapBrushPointToGrid: p => p,
    symmetryCenter: { x: 80, y: 50 }, optimizedRotationEnabled: true, invalidateStrokeSegment: segment,
    invalidateCompositeRect: rect, isoLineAlignmentActive: false, inputRef, scheduleDraw })
  const input = createStrokeCanvasInput({ inputRef, lineAnchorHistoryRef, repeatedDocumentPointsAt: geometry, t: (key: string) => key,
    compositeCacheRef: { current: { retainLivePreview: vi.fn(), clearLivePreview: vi.fn() } } } as unknown as Parameters<typeof createStrokeCanvasInput>[0])
  const color = { r: 12, g: 64, b: 128, a: 255 }, point = { x: 3, y: 4 }
  const event = { clientX: 3, clientY: 4, button: 0, pointerType: 'mouse', timeStamp: 10 } as React.PointerEvent<HTMLCanvasElement>
  const down = () => start({ session, editableLayer: layer, tilemapPixelEditBlocked: false, brushDynamicsAtEvent: () => ({
    size: session.brushSize, opacityScale: 1, angle: 0, gradientAmount: null }), event, point,
    activeBrushImage: null, brushPatternOrigin: p => p, activeColor: () => color, brushGradientAt: () => undefined, pixelEditSelection: session.selection,
    activeBrushTexture: 'solid', proceduralAntialiasStrength: 0, activeBrushPaintMode: 'paint', activeBrushDither: undefined, tilemapEditDragState: {} })
  const move = (...coords: number[][]) => {
    const drag = inputRef.current.drag!, previousPoint = drag.last
    const [x, y] = coords.at(-1)!
    drag.last = { x, y } // Pointer router already recorded the dispatched endpoint.
    input.moveRaster({ drag, session, event, previousPoint, pointerSamples: coords.map(([clientX, clientY]) => ({
      clientX, clientY, pointerType: 'mouse', pressure: undefined, previousPressure: undefined, pressureAvailable: false })) })
  }
  const up = () => input.endRaster({ drag: inputRef.current.finish()!, session, state: useWorkspace.getState() })
  return { doc, session, down, move, up, inputRef, lineAnchorHistoryRef, rect, segment, done: () => pendingRasterEditsDone(doc.id),
    pixel: (x: number, y: number) => readLayerPacked(doc, layer, y * layer.width + x) }
}

it('queues every turn and the final single-sample move, and applies queued undo after the single history commit', async () => {
  const s = setup(); s.down()
  expect(s.pixel(3, 4)).toBe(0)
  s.move([83, 4], [83, 45]); s.move([135, 45]); s.up()
  useWorkspace.getState().undo()
  TestWorker.latest!.drain(); await s.done()
  expect(s.session.history.length).toBe(1)
  expect(s.pixel(135, 45)).toBe(0)
  useWorkspace.getState().redo()
  for (const [x, y] of [[3, 4], [40, 4], [83, 30], [135, 45]]) expect(s.pixel(x, y)).not.toBe(0)
  expect(s.pixel(40, 20)).toBe(0)
  expect(s.segment).not.toHaveBeenCalled()
  for (const [r, ids] of s.rect.mock.calls) {
    expect(r.width).toBeLessThanOrEqual(64); expect(r.height).toBeLessThanOrEqual(64); expect(ids).toEqual([s.doc.activeLayerId])
  }
})

it.each(['cancel', 'failure'] as const)('rolls back published pixels and permits a later edit after %s', async reason => {
  const s = setup(); s.down(); TestWorker.latest!.drain()
  expect(s.pixel(3, 4)).not.toBe(0)
  if (reason === 'cancel') canvasRasterWorkerFor(s.inputRef.current.drag)!.cancel()
  else TestWorker.latest!.onerror!({ message: 'worker failed' })
  await s.done(); s.up()
  expect(s.pixel(3, 4)).toBe(0); expect(s.session.history.length).toBe(0)
  if (reason === 'failure') expect(useWorkspace.getState().message).toBe('worker failed')
  s.down(); s.up(); TestWorker.latest!.drain(); await s.done()
  expect(s.session.history.length).toBe(1)
  expect(s.lineAnchorHistoryRef.current!.baseline.get(4 * 160 + 3)).toBe(0)
})

it('routes a perfect-pixel gesture through the general Worker and the same history release', async () => {
  const s = setup()
  s.session.perfectPixels = true
  const requests: string[] = []
  class GeneralWorker {
    onmessage?: (event: { data: GeneralStrokeReply }) => void
    engine?: GeneralRasterStrokeEngine
    pending?: IterableIterator<GeneralStrokeReply>
    terminate() {}
    postMessage(input: GeneralStrokeRequest) {
      const request = structuredClone(input)
      requests.push(request.type)
      queueMicrotask(() => {
        switch (request.type) {
          case 'prepare': this.engine = new GeneralRasterStrokeEngine(request.start); return
          case 'pixels': case 'selection': this.engine!.load(request.offset, request.words, request.type === 'selection'); return
          case 'start': this.pending = this.engine!.stamp(); break
          case 'move': this.pending = this.engine!.move(request.move); break
          case 'finish': this.onmessage?.({ data: { type: 'finished' } }); return
          case 'ack': break
        }
        const packet = this.pending!.next()
        if (!packet.done) this.onmessage?.({ data: packet.value })
      })
    }
  }
  vi.stubGlobal('Worker', GeneralWorker)
  s.down(); s.move([4, 4], [4, 5], [5, 5]); s.up()
  expect(s.pixel(3, 4)).toBe(0)
  await s.done()
  expect(requests).toContain('move'); expect(requests.at(-1)).toBe('finish')
  expect(s.session.history.length).toBe(1)
  expect(s.pixel(3, 4)).not.toBe(0); expect(s.pixel(5, 5)).not.toBe(0)
  useWorkspace.getState().undo(); expect(s.pixel(5, 5)).toBe(0)
})

it('rolls back an active stroke if the canvas unmounts, then ignores its late replies', async () => {
  const s = setup()
  const hook = renderHook(() => useCanvasInteractionCancel({ session: s.session, inputRef: s.inputRef } as Parameters<typeof useCanvasInteractionCancel>[0]))
  s.down(); TestWorker.latest!.drain(); expect(s.pixel(3, 4)).not.toBe(0)
  s.move([25, 4]); hook.unmount(); TestWorker.latest!.drain(); await s.done()
  expect(s.pixel(3, 4)).toBe(0); expect(s.pixel(25, 4)).toBe(0); expect(s.session.history.length).toBe(0)
})

function sparseSetup() {
  const s = setup(), layer = s.doc.layers[0], tileSize = 64
  const data = new Uint8Array(tileSize * tileSize * 4)
  data.set([31, 127, 55, 91], (4 * tileSize + 3) * 4)
  installRuntimeRaster(layer, { kind: 'sparse-tiles-v1', format: 'rgba', width: layer.width, height: layer.height,
    tileSize, data, tileOffsets: Int32Array.of(1, 0, 0, 0, 0, 0) })
  return s
}

it('cancels a stroke while its sparse baseline is preparing', async () => {
  const s = sparseSetup(), baseline = s.pixel(3, 4)
  s.down(); s.move([85, 4]); canvasRasterWorkerFor(s.inputRef.current.drag)!.cancel()
  await s.done()
  expect(s.pixel(3, 4)).toBe(baseline); expect(s.pixel(85, 4)).toBe(0); expect(s.session.history.length).toBe(0)
})

it('retains input arriving during sparse preparation and restores the original pixel on undo', async () => {
  const s = sparseSetup(), baseline = s.pixel(3, 4)
  s.down(); s.move([85, 4]); s.up()
  await vi.waitFor(() => expect(TestWorker.latest).toBeDefined())
  TestWorker.latest!.drain(); await s.done()
  expect(s.pixel(85, 4)).not.toBe(0)
  useWorkspace.getState().undo()
  expect(s.pixel(85, 4)).toBe(0); expect(s.pixel(3, 4)).toBe(baseline)
})

it('clips an actual stroke to a cropped selection mask and preserves holes', async () => {
  const s = setup()
  s.session.selection = { x: 3, y: 4, width: 4, height: 1, mask: Uint8Array.of(1, 0, 1, 1) }
  s.down(); s.move([12, 4]); s.up(); TestWorker.latest!.drain(); await s.done()
  expect([3, 4, 5, 6, 7].map(x => Boolean(s.pixel(x, 4)))).toEqual([true, false, true, true, false])
})

it('finishes a released stroke in its original document after switching tabs', async () => {
  const s = setup(); s.down(); s.move([14, 4]); s.up()
  const other = createDocument('other', 20, 20, 'rgba', false)
  useWorkspace.getState().addSession(other)
  TestWorker.latest!.drain(); await s.done()
  expect(useWorkspace.getState().activeId).toBe(other.id)
  expect(s.pixel(14, 4)).not.toBe(0); expect(s.session.history.length).toBe(1)
  expect(useWorkspace.getState().sessions.find(item => item.document === other)!.history.length).toBe(0)
})

it('discards stale replies after an external write without overwriting the new color', async () => {
  const s = setup(); s.down(); TestWorker.latest!.drain()
  const at = 4 * 160 + 3, layer = s.doc.layers[0]
  writeLayerColor(s.doc, layer, at, { r: 236, g: 91, b: 55, a: 255 })
  const external = s.pixel(3, 4)
  s.move([9, 4]); s.up(); TestWorker.latest!.drain(); await s.done()
  expect(s.pixel(3, 4)).toBe(external)
  expect(s.pixel(9, 4)).toBe(0)
  expect(s.session.history.length).toBe(0)
})

it('retains the synchronous raster painter when Workers are unavailable', () => {
  const s = setup(); vi.stubGlobal('Worker', undefined); s.down()
  expect(TestWorker.latest).toBeUndefined(); expect(s.pixel(3, 4)).not.toBe(0)
})
