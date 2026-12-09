import { afterEach, expect, it, vi } from 'vitest'
import { createDocument, readLayerColorAt, writeLayerColor } from '@/core/document-model'
import { beginPixelEdit } from '@/core/history'
import { configureRuntimeDiagnostics, resetRuntimeDiagnosticsForTests, runtimeDiagnosticSnapshot } from '@/core/runtime-diagnostics'
import { loadEditorPreferences } from '@/core/file-preferences'
import { patchBrushDynamicsMapping } from '@/core/pressure'
import { beginBrushSpeedTracking, type CanvasDragState } from '@/core/canvas-input'
import { useWorkspace } from '@/store/workspace'
import { processRasterStrokeMove } from './canvas-raster-stroke'
import type { SelectionRect } from '@shared/types-selection'

afterEach(() => useWorkspace.setState({sessions: [], activeId: null}))

it.each(['simple', 'lock-alpha'] as const)('keeps all live 256px %s writes visible across coalesced turns without refreshing the whole tip', inkMode => {
  const document = createDocument('round drag', 512, 512, 'rgba')
  useWorkspace.getState().addSession(document)
  const session = useWorkspace.getState().sessions[0], layer = document.layers[0]
  Object.assign(session, { tool: 'pencil', inkMode, brushSize: 256, brushShape: 'round', perfectPixels: false, brushImage: null })
  if (inkMode === 'lock-alpha') layer.pixels.fill(128)
  const edit = beginPixelEdit(layer.id), start = { x: 240, y: 240 }
  const drag: CanvasDragState = { kind: 'draw', edit, start, last: start, color: { r: 255, g: 0, b: 0, a: 255 } }
  const words = new Uint32Array(layer.pixels.buffer, layer.pixels.byteOffset, 512 * 512), visible = words.slice(), before = words.slice()
  function move(samples: number[][]) {
    let area = 0
    const refresh = (r: SelectionRect) => {
      area += r.width * r.height
      for (let y = r.y; y < r.y + r.height; y++) for (let x = r.x; x < r.x + r.width; x++)
        visible[y * 512 + x] = words[(y - layer.offsetY) * layer.width + x - layer.offsetX]
    }
    const requestDraw = vi.fn()
    processRasterStrokeMove({ session, drag, previousPoint: drag.last, pointerType: 'mouse', preferences: loadEditorPreferences(),
      pointerSamples: samples.map(([clientX, clientY]) => ({ clientX, clientY })) },
    { documentPointsAt: (x, y) => ({ local: { x, y }, repeated: { x, y }, offset: { x: 0, y: 0 } }) },
    { rect: refresh, strokeSegment: vi.fn(), all: vi.fn(), requestDraw })
    expect(requestDraw).toHaveBeenCalledOnce()
    for (let y = 0; y < layer.height; y++) for (let x = 0; x < layer.width; x++) {
      if (visible[(y + layer.offsetY) * 512 + x + layer.offsetX] !== words[y * layer.width + x]) throw Error(`missed write at ${x},${y}`)
    }
    return area
  }
  move([[241, 240]])
  const area = move([[242, 240], [243, 240], [244, 240]])
  expect(area).toBeGreaterThan(0)
  expect(area).toBeLessThan(256 * 256 / 4)
  move([[245, 242], [242, 248], [240, 246]])
  expect(visible[248 * 512 + 240] & 255).toBe(255)
  useWorkspace.getState().commitPixelEdit(edit, 'round stroke'); useWorkspace.getState().undo()
  expect(words.every((word, i) => word === before[i])).toBe(true)
})

it('paints the final coalesced sample, invalidates local regions and preserves one undo edit', () => {
  useWorkspace.setState({sessions: [], activeId: null})
  const document = createDocument('stroke pipeline', 8, 8, 'rgba')
  useWorkspace.getState().addSession(document)
  const session = useWorkspace.getState().sessions[0], layer = document.layers[0]
  session.brushSize = 1
  session.tool = 'pencil'
  const color = {r: 250, g: 30, b: 60, a: 255}, edit = beginPixelEdit(layer.id)
  const invalidation = {strokeSegment: vi.fn(), rect: vi.fn(), all: vi.fn(), requestDraw: vi.fn()}
  processRasterStrokeMove({
    session, drag: {kind: 'draw', start: {x: 1, y: 1}, last: {x: 1, y: 1}, edit, color},
    previousPoint: {x: 1, y: 1}, pointerType: 'mouse', preferences: loadEditorPreferences(),
    pointerSamples: [{clientX: 2, clientY: 1}, {clientX: 5, clientY: 1}]
  }, {documentPointsAt: (x, y) => ({local: {x, y}, repeated: {x, y}, offset: {x: 0, y: 0}})}, invalidation)
  expect(readLayerColorAt(document, layer, 5, 1)).toEqual(color)
  expect(invalidation.all).not.toHaveBeenCalled()
  expect(invalidation.rect).toHaveBeenCalled()
  useWorkspace.getState().commitPixelEdit(edit, 'stroke')
  useWorkspace.getState().undo()
  expect(readLayerColorAt(document, document.layers[0], 5, 1).a).toBe(0)
})


it('keeps a coalesced eraser turn rather than erasing a shortcut through untouched pixels', () => {
  const document = createDocument('eraser turn', 12, 12, 'rgba')
  useWorkspace.getState().addSession(document)
  const session = useWorkspace.getState().sessions[0], layer = document.layers[0]
  const opaque = { r: 120, g: 30, b: 60, a: 255 }
  for (let i = 0; i < 144; i++) writeLayerColor(document, layer, i, opaque)
  session.brushSize = 1; session.tool = 'eraser'
  const edit = beginPixelEdit(layer.id)
  const invalidation = { strokeSegment: vi.fn(), rect: vi.fn(), all: vi.fn(), requestDraw: vi.fn() }
  processRasterStrokeMove({ session, drag: { kind: 'draw', start: { x: 2, y: 2 }, last: { x: 2, y: 2 }, edit, color: { ...opaque, a: 0 } },
    previousPoint: { x: 2, y: 2 }, pointerType: 'mouse', preferences: loadEditorPreferences(),
    pointerSamples: [{ clientX: 2, clientY: 8 }, { clientX: 8, clientY: 8 }]
  }, { documentPointsAt: (x, y) => ({ local: { x, y }, repeated: { x, y }, offset: { x: 0, y: 0 } }) }, invalidation)
  expect(readLayerColorAt(document, layer, 2, 6).a).toBe(0)
  expect(readLayerColorAt(document, layer, 6, 8).a).toBe(0)
  expect(readLayerColorAt(document, layer, 5, 5)).toEqual(opaque)
  expect(invalidation.requestDraw).toHaveBeenCalledOnce()
  useWorkspace.getState().commitPixelEdit(edit, 'erase')
  useWorkspace.getState().undo()
  expect(readLayerColorAt(document, document.layers[0], 2, 6)).toEqual(opaque)
})

it('applies pressure size mapping to a raster stroke sample', () => {
  const document = createDocument('pressure size', 32, 32, 'rgba')
  useWorkspace.getState().addSession(document)
  const session = useWorkspace.getState().sessions[0], layer = document.layers[0]
  session.brushSize = 8
  session.tool = 'pencil'
  session.brushDynamics = patchBrushDynamicsMapping(session.brushDynamics, 'size', {
    sensor: 'pressure', outputMin: 25, outputMax: 100, inputMin: 0, inputMax: 100, curve: 'linear'
  })
  const edit = beginPixelEdit(layer.id)
  const invalidation = { strokeSegment: vi.fn(), rect: vi.fn(), all: vi.fn(), requestDraw: vi.fn() }
  processRasterStrokeMove({
    session, drag: { kind: 'draw', start: { x: 8, y: 8 }, last: { x: 8, y: 8 }, edit, color: { r: 255, g: 0, b: 0, a: 255 }, lastBrushSize: 2 },
    previousPoint: { x: 8, y: 8 }, pointerType: 'pen', preferences: loadEditorPreferences(),
    pointerSamples: [{ clientX: 16, clientY: 8, pointerType: 'pen', pressure: 1, pressureAvailable: true, previousPressure: 0 }]
  }, { documentPointsAt: (x, y) => ({ local: { x, y }, repeated: { x, y }, offset: { x: 0, y: 0 } }) }, invalidation)
  expect(readLayerColorAt(document, layer, 16, 11).a).toBe(255)
})

it.each(['pencil', 'eraser'] as const)('lets a moving %s grow from 1–2 pixels and shrink again with pressure', tool => {
  const document = createDocument('moving pressure', 96, 32, 'rgba')
  useWorkspace.getState().addSession(document)
  const session = useWorkspace.getState().sessions[0], layer = document.layers[0]
  const color = { r: 255, g: 0, b: 0, a: 255 }
  if (tool === 'eraser') for (let i = 0; i < 96 * 32; i++) writeLayerColor(document, layer, i, color)
  Object.assign(session, { tool, brushSize: 8, brushShape: 'square', perfectPixels: false, brushImage: null })
  session.brushDynamics = patchBrushDynamicsMapping(session.brushDynamics, 'size', {
    sensor: 'pressure', outputMin: 0, outputMax: 100, inputMin: 0, inputMax: 100, curve: 'linear'
  })
  const drag: CanvasDragState = {
    kind: 'draw', start: { x: 8, y: 16 }, last: { x: 8, y: 16 },
    edit: beginPixelEdit(layer.id), color: tool === 'eraser' ? { ...color, a: 0 } : color,
    lastBrushSize: 1,
    brushSpeed: beginBrushSpeedTracking({ clientX: 8, clientY: 16, timeStamp: 0 })
  }
  const move = (x: number, pressure: number) => processRasterStrokeMove({
    session, drag, previousPoint: drag.last, pointerType: 'pen', preferences: loadEditorPreferences(),
    pointerSamples: [{ clientX: x, clientY: 16, timeStamp: x * 2, pointerType: 'pen', pressure, pressureAvailable: true }]
  }, { documentPointsAt: (x, y) => ({ local: { x, y }, repeated: { x, y }, offset: { x: 0, y: 0 } }) },
  { strokeSegment: vi.fn(), rect: vi.fn(), all: vi.fn(), requestDraw: vi.fn() })
  move(10, 1)
  expect(drag.lastBrushSize).toBeGreaterThan(1)
  for (let x = 12; x <= 40; x += 2) move(x, 1)
  expect(drag.lastBrushSize).toBe(8)
  expect(readLayerColorAt(document, layer, 40, 19).a).toBe(tool === 'eraser' ? 0 : 255)
  for (let x = 42; x <= 80; x += 2) move(x, 0)
  expect(drag.lastBrushSize).toBe(1)
  expect(readLayerColorAt(document, layer, 80, 19).a).toBe(tool === 'eraser' ? 255 : 0)
})

it('applies a pressure size change immediately during fast pointer motion', () => {
  const document = createDocument('fast pressure', 32, 32, 'rgba')
  useWorkspace.getState().addSession(document)
  const session = useWorkspace.getState().sessions[0], layer = document.layers[0]
  Object.assign(session, { tool: 'pencil', brushSize: 16, brushShape: 'square', perfectPixels: false, brushImage: null })
  session.brushDynamics = patchBrushDynamicsMapping(session.brushDynamics, 'size', {
    sensor: 'pressure', outputMin: 0, outputMax: 100, inputMin: 0, inputMax: 100, curve: 'linear'
  })
  const drag: CanvasDragState = {
    kind: 'draw', start: { x: 8, y: 16 }, last: { x: 8, y: 16 },
    edit: beginPixelEdit(layer.id), color: { r: 255, g: 0, b: 0, a: 255 }, lastBrushSize: 16,
    brushSpeed: beginBrushSpeedTracking({ clientX: 8, clientY: 16, timeStamp: 0 })
  }
  processRasterStrokeMove({
    session, drag, previousPoint: drag.last, pointerType: 'pen', preferences: loadEditorPreferences(),
    pointerSamples: [{ clientX: 9, clientY: 16, timeStamp: 1, pointerType: 'pen', pressure: 0, pressureAvailable: true }]
  }, { documentPointsAt: (x, y) => ({ local: { x, y }, repeated: { x, y }, offset: { x: 0, y: 0 } }) },
  { strokeSegment: vi.fn(), rect: vi.fn(), all: vi.fn(), requestDraw: vi.fn() })
  expect(drag.lastBrushSize).toBe(1)
})

it('reports coalesced paint work and exclusive stage times for each slow ink mode', () => {
  const document = createDocument('diagnostic drag', 32, 32, 'rgba')
  useWorkspace.getState().addSession(document)
  const session = useWorkspace.getState().sessions[0], layer = document.layers[0]
  Object.assign(session, { tool: 'pencil', brushSize: 3, brushShape: 'square', perfectPixels: false })
  const preferences = loadEditorPreferences()
  let now = 100
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  configureRuntimeDiagnostics(() => {})
  try {
    for (const inkMode of ['simple', 'copy-alpha-color', 'lock-alpha'] as const) {
      session.inkMode = inkMode
      processRasterStrokeMove({
        session, drag: { kind: 'draw', start: { x: 1, y: 1 }, last: { x: 1, y: 1 }, edit: beginPixelEdit(layer.id) },
        previousPoint: { x: 1, y: 1 }, pointerType: 'mouse', preferences,
        pointerSamples: [{ clientX: 3, clientY: 1 }, { clientX: 3, clientY: 1 }, { clientX: 4, clientY: 2 }]
      }, { documentPointsAt(x, y) {
        now += 5
        return { local: { x, y }, repeated: { x, y }, offset: { x: 0, y: 0 } }
      } }, { rect: () => { now += 2 }, requestDraw: () => { now += 3 }, strokeSegment: vi.fn(), all: vi.fn() })
    }
    const events = runtimeDiagnosticSnapshot().filter(event => event.name === 'canvas.raster-stroke.move')
    expect(events.map(event => event.detail.inkMode)).toEqual(['simple', 'copy-alpha-color', 'lock-alpha'])
    for (const { detail } of events) {
      expect(detail).toMatchObject({ documentId: document.id, layerId: layer.id, tool: 'pencil', brushShape: 'square',
        brushSize: 3, imageBrush: false, pointerSamples: 3, paintLines: 2, paintStamps: 0, stageTiming: 'exclusive-wall-time' })
      expect(detail.dirtyRects).toBeGreaterThan(0)
      expect(detail.dirtyRectPixels).toBeGreaterThan(0)
      expect(detail.stages).toBe(`prepare:0.0ms,samples:15.0ms,paint:0.0ms,invalidation:${(Number(detail.dirtyRects) * 2).toFixed(1)}ms,schedule:3.0ms`)
    }
  } finally {
    clock.mockRestore()
    resetRuntimeDiagnosticsForTests()
  }
})
