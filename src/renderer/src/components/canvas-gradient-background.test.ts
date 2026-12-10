import { afterEach, expect, it, vi } from 'vitest'
import { createDocument, getActiveLayer, createLayer } from '@/core/document-model'
import type { CanvasDragState } from '@/core/canvas-input-contracts'
import { backgroundGradientFor, startGradientBackground, type GradientReply, type GradientRequest } from './canvas-gradient-background'
import type { GradientPreviewFrame } from './canvas-gradient-preview-raster'
import { CanvasInputState } from '@/core/canvas-input-controller'
import { useWorkspace } from '@/store/workspace'
import { sessionFromDocument } from '@/store/workspace-session'
import { createFillCanvasInput } from './canvas-input-fill'
import { DEFAULT_CHECKERBOARD_PREFERENCES } from '@/core/file-preferences'

class WorkerDouble {
  static current: WorkerDouble
  messages: GradientRequest[] = []
  onmessage!: (event: { data: GradientReply }) => void
  terminate = vi.fn()
  constructor() { WorkerDouble.current = this }
  postMessage(message: GradientRequest, transfers: ArrayBuffer[] = []) { this.messages.push(structuredClone(message, { transfer: transfers })) }
}
const seed = { x: 0, y: 0 }
const options = { gradientTolerance: 0, gradientContiguous: true, fillReference: 'current-layer', fillConnectivity: 4 } as const
const frame = (x: number): GradientPreviewFrame => ({ start: seed, last: { x, y: 1 }, startColor: { r: 0, g: 0, b: 0, a: 255 },
  endColor: { r: 20, g: 30, b: 40, a: 255 }, gradientDither: 'none', gradientType: 'linear', previewFromX: 0, previewFromY: 0,
  previewToX: 30, previewToY: 30, deviceScale: { x: 1, y: 1 }, view: { zoom: 1 }, previewOriginX: 0, previewOriginY: 0,
  originX: 0, originY: 0, checkerboard: DEFAULT_CHECKERBOARD_PREFERENCES, revision: 0, isolatedLayerMask: false })
function setup() {
  vi.stubGlobal('Worker', WorkerDouble)
  const document = createDocument('gradient worker', 512, 512, 'rgba')
  const layer = getActiveLayer(document)
  const draw = vi.fn()
  const drag: CanvasDragState = { kind: 'gradient', start: seed, last: { x: 2, y: 1 } }
  startGradientBackground(drag, document, layer, seed, options, draw)
  return { drag, document, layer, draw, background: backgroundGradientFor(drag)!, worker: WorkerDouble.current }
}
afterEach(() => vi.unstubAllGlobals())

it('sends a private baseline before preview, drops superseded geometry, and closes stale bitmaps', async () => {
  const { background, worker, drag, layer } = setup()
  const bytes = layer.pixels.byteLength
  background.preview(frame(1), null)
  await vi.waitFor(() => expect(worker.messages.map(message => message.type)).toEqual(['start']))
  expect(layer.pixels.byteLength).toBe(bytes)
  worker.onmessage({ data: { type: 'region', region: { x: 0, y: 0, width: 512, height: 512 }, duration: 1 } })
  expect(drag.gradientPaintRegion?.width).toBe(512)
  background.preview(frame(2), null)
  background.preview(frame(3), null)
  const bitmap = () => ({ close: vi.fn() }) as unknown as ImageBitmap
  const result = (image: ImageBitmap) => ({ image, targetX: 0, targetY: 0, targetWidth: 30, targetHeight: 30,
    path: 'smooth', composite: 'static-stack', sourcePixels: 900, visiblePixels: 900, prepare: 1, raster: 2, upload: 1 })
  const stale = bitmap()
  worker.onmessage({ data: { type: 'preview', id: 1, result: result(stale) } })
  expect(stale.close).toHaveBeenCalledOnce()
  expect(worker.messages.flatMap(m => m.type === 'preview' ? [m.id] : [])).toEqual([1, 3])
  const latest = bitmap()
  worker.onmessage({ data: { type: 'preview', id: 3, result: result(latest) } })
  expect(background.preview(frame(3), null)?.image).toBe(latest)
  expect(background.preview(frame(4), null)?.image).toBe(latest)
  background.finish(false)
  expect(latest.close).toHaveBeenCalledOnce()
  expect(worker.terminate).toHaveBeenCalledOnce()
  const late = bitmap()
  worker.onmessage({ data: { type: 'preview', id: 4, result: result(late) } })
  expect(late.close).toHaveBeenCalledOnce()
})

it('resolves the exact original seed on early release and ignores the late region', () => {
  const { background, drag, worker } = setup()
  drag.start = { x: 20, y: 20 }
  background.finish(true)
  expect(drag.gradientPaintRegion).toMatchObject({ x: 0, y: 0, width: 512, height: 512 })
  worker.onmessage({ data: { type: 'region', region: null, duration: 0 } })
  expect(drag.gradientPaintRegion?.width).toBe(512)
})

it('cancels a region before the first snapshot without publishing pixels or requesting a draw', async () => {
  const { background, worker, drag, draw } = setup()
  background.finish(false)
  worker.onmessage({ data: { type: 'region', region: { x: 0, y: 0, width: 4, height: 4 }, duration: 1 } })
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(worker.messages).toEqual([])
  expect(draw).not.toHaveBeenCalled()
  expect(drag.gradientPaintRegion).toBeNull()
})

it.each(['history', 'frame', 'layer'] as const)('ignores a late seed and an instant release after changing %s', change => {
  vi.stubGlobal('Worker', WorkerDouble)
  const session = sessionFromDocument(createDocument('instant gesture', 512, 512, 'rgba'))
  session.tool = 'fill'
  const layer = getActiveLayer(session.document)
  const other = createLayer('other', 512, 512, 'rgba')
  session.document.layers.push(other)
  useWorkspace.setState({ sessions: [session], activeId: session.document.id })
  const inputRef = { current: new CanvasInputState() }
  const input = createFillCanvasInput({ inputRef, draw: vi.fn(), scheduleDraw: vi.fn(),
    gradientPreviewCoverageCacheRef: { current: null }, gradientStopsForButton: () => undefined,
    freeTileSourceEditForDrag: () => null, gradientDither: 'none', gradientType: 'linear',
    gradientGeometryOptionsForDrag: () => undefined, paintSelectionForDrag: () => null,
    t: (key: string) => key } as unknown as Parameters<typeof createFillCanvasInput>[0])
  input.beginFill({ session, canEditLayer: true, point: seed, fillKind: 'gradient', event: { pointerId: 1, button: 0 },
    activeColor: () => session.primaryColor, editableLayer: layer, tilemapEditDragState: {} } as Parameters<typeof input.beginFill>[0])
  const drag = inputRef.current.drag!
  drag.last = { x: 20, y: 10 }
  if (change === 'history') session.contentRevision++
  if (change === 'frame') session.document.animation!.activeFrameId = 'another-frame'
  if (change === 'layer') session.document.activeLayerId = other.id
  WorkerDouble.current.onmessage({ data: { type: 'region', region: { ...seed, width: 512, height: 512 }, duration: 0 } })
  inputRef.current.finish()
  input.endGradient({ drag, session, state: useWorkspace.getState() })
  expect(session.history.canUndo).toBe(false)
  expect(WorkerDouble.current.terminate).toHaveBeenCalledOnce()
  expect(drag.gradientPaintRegion).toBeNull()
  useWorkspace.setState({ sessions: [], activeId: null })
})

it('commits the latest drag geometry before the seed returns and undoes that single edit', () => {
  const { drag, document, worker } = setup()
  const session = sessionFromDocument(document)
  useWorkspace.setState({ sessions: [session], activeId: document.id })
  const red = { r: 255, g: 0, b: 0, a: 255 }, blue = { r: 0, g: 0, b: 255, a: 255 }
  Object.assign(drag, { color: red, gradientEndColor: blue, last: { x: 5, y: 0 } })
  const layer = getActiveLayer(document)
  const input = createFillCanvasInput({ draw: vi.fn(), gradientPreviewCoverageCacheRef: { current: null },
    freeTileSourceEditForDrag: () => null, gradientDither: 'none', gradientType: 'linear', gradientGeometryOptionsForDrag: () => undefined,
    paintSelectionForDrag: () => null, t: (key: string) => key } as unknown as Parameters<typeof createFillCanvasInput>[0])
  input.endGradient({ drag, session, state: useWorkspace.getState(), targetLayer: layer })
  expect(worker.terminate).toHaveBeenCalledOnce()
  expect(Array.from(layer.pixels.slice(0, 4))).toEqual([255, 0, 0, 255])
  expect(Array.from(layer.pixels.slice(8, 12))).toEqual([153, 0, 102, 255])
  expect(Array.from(layer.pixels.slice(20, 24))).toEqual([0, 0, 255, 255])
  useWorkspace.getState().undo()
  expect(session.history.canUndo).toBe(false)
  expect(getActiveLayer(document).pixels.some(value => value !== 0)).toBe(false)
  useWorkspace.setState({ sessions: [], activeId: null })
})

it.each(['middle stop', 'endpoint'])('loads the backdrop before showing a translucent %s on an ordinary top layer', async change => {
  vi.stubGlobal('Worker', WorkerDouble)
  const doc = createDocument('top gradient', 512, 512, 'rgba')
  const lower = getActiveLayer(doc), top = createLayer('top', 512, 512, 'rgba')
  lower.pixels[3] = 127
  doc.layers.push(top)
  const drag: CanvasDragState = { kind: 'gradient', start: seed, last: { x: 4, y: 4 } }
  startGradientBackground(drag, doc, top, seed, options, vi.fn())
  const worker = WorkerDouble.current, background = backgroundGradientFor(drag)!
  const opaque = frame(1)
  background.preview(opaque, null)
  await vi.waitFor(() => expect(worker.messages[0]?.type).toBe('start'))
  const start = worker.messages[0]
  expect(start.type === 'start' && start.document.layers.map(layer => layer.id)).toEqual([top.id])
  worker.onmessage({ data: { type: 'region', region: { ...seed, width: 512, height: 512 }, duration: 1 } })
  expect(worker.messages.map(message => message.type)).toEqual(['start', 'preview'])
  worker.onmessage({ data: { type: 'preview', id: 1, result: null } })
  const translucent = frame(2)
  const color = { ...opaque.startColor, a: 127 }
  if (change === 'middle stop') translucent.activeGradientStops = [{ position: 0, color: opaque.startColor }, { position: 0.5, color }, { position: 1, color: opaque.endColor }]
  else translucent.endColor = color
  background.preview(translucent, null)
  background.preview({ ...translucent, last: { x: 99, y: 2 } }, null)
  await vi.waitFor(() => expect(worker.messages.map(message => message.type)).toEqual(['start', 'preview', 'stack', 'preview']))
  const stack = worker.messages[2], final = worker.messages[3]
  expect(stack.type === 'stack' && stack.document.layers.map(layer => layer.id)).toEqual([lower.id, top.id])
  expect(stack.type === 'stack' && stack.document.layers[0].pixels[3]).toBe(127)
  expect(final.type === 'preview' && final.frame.last.x).toBe(99)
  background.finish(false)
})
