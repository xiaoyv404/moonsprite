import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CanvasInputState, PointerPressureAdapter } from '@/core/canvas-input'
import { createDocument } from '@/core/document-model'
import { useWorkspace } from '@/store/workspace'
import { sessionFromDocument } from '@/store/workspace-session'
import { createCanvasPointerMove } from './canvas-pointer-move'
import { useCanvasBrushOverlay } from './useCanvasBrushOverlay'
import { publishCanvasPointerStatus } from './canvas-render-status'
import { SELECTION_SIZE_PREVIEW_EVENT, type SelectionSizePreviewDetail } from './selection-size-preview-events'

afterEach(() => { cleanup(); useWorkspace.setState({ sessions: [], activeId: null }) })

it.each([
  ['hand', 'status'], ['zoom', 'status'], ['rotate', 'status'], ['move', 'status'], ['text', 'status'],
  ['fill', 'main'], ['airbrush', 'main'], ['shape', 'main'], ['line', 'main'], ['selection', 'main'],
  ['pencil', 'overlay'], ['eraser', 'overlay'], ['smooth', 'overlay'], ['slice', 'main']
] as const)('%s hover keeps its visual owner (%s) through 30 positions', (tool, owner) => {
  const session = sessionFromDocument(createDocument('hover', 128, 128, 'rgba'))
  Object.assign(session, { tool: tool === 'slice' ? 'move' : tool, moveKind: tool === 'slice' ? 'slice' : 'move',
    brushShape: 'round', brushTexture: 'solid', inkMode: 'simple', selectionKind: 'rectangle', fillKind: 'bucket' })
  useWorkspace.setState({ sessions: [session], activeId: session.document.id })
  const input = new CanvasInputState(), canvas = document.createElement('canvas')
  input.pointer.visible = true
  const main = vi.fn(), overlay = vi.fn(), cursor = vi.fn(), status = vi.fn(() => input.pointer.point.x)
  const common = { session, inputRef: { current: input }, liveViewRef: { current: session.view }, scheduleDraw: main }
  const { result } = renderHook(() => useCanvasBrushOverlay({ ...common,
    brushPreviewMode: 'full', drawingBrushPreviewEnabled: true } as unknown as Parameters<typeof useCanvasBrushOverlay>[0]))
  const move = createCanvasPointerMove({ ...common, canvasRef: { current: canvas }, liveInputSession: () => session,
    pressureAdapterRef: { current: new PointerPressureAdapter() }, moveSymmetry: () => false, autoPanSelection: vi.fn(), updateCursor: cursor,
    lineConnectionPreviewActive: () => false, localPoint: (e: PointerEvent) => ({ x: e.clientX, y: e.clientY }),
    activeLayer: session.document.layers[0], modifierActive: () => false, brushPreviewOverlaySupported: result.current.brushPreviewOverlaySupported,
    scheduleHoverStatus: status, scheduleBrushPreviewOverlay: overlay, moveQuickSampling: () => false
  } as unknown as Parameters<typeof createCanvasPointerMove>[0])
  main.mockClear()
  const xs = Array.from({ length: 30 }, (_, i) => i)
  for (const x of xs) {
    const e = { clientX: x, clientY: 16, buttons: 0, pointerType: 'mouse', pointerId: 1, pressure: 0 }
    move({ ...e, nativeEvent: e, currentTarget: canvas } as unknown as Parameters<typeof move>[0])
  }
  expect(input.pointer.point.x).toBe(29)
  expect(cursor).toHaveBeenCalledTimes(30)
  expect(main).toHaveBeenCalledTimes(owner === 'main' ? 30 : 0)
  expect(overlay).toHaveBeenCalledTimes(owner === 'overlay' ? 30 : 0)
  if (owner !== 'main') expect(status.mock.results.map(r => r.value)).toEqual(xs)
})

it('publishes changed coordinates without a draw or size and does not repeat an identical detail', () => {
  const session = sessionFromDocument(createDocument('status', 128, 128, 'rgba')), input = new CanvasInputState()
  const ref = { current: null as SelectionSizePreviewDetail | null }, events: SelectionSizePreviewDetail[] = []
  const receive = (e: Event) => events.push((e as CustomEvent<SelectionSizePreviewDetail>).detail)
  window.addEventListener(SELECTION_SIZE_PREVIEW_EVENT, receive)
  try {
    for (const x of [5, 5, 8]) {
      input.pointer.point = { x, y: 9 }
      publishCanvasPointerStatus(input, session, session.shapeRatio, ref)
    }
    expect(events).toHaveLength(2)
    expect(events[1]).toEqual({ documentId: session.document.id, size: null, toolDetails: expect.stringContaining('(8, 9)') })
  } finally { window.removeEventListener(SELECTION_SIZE_PREVIEW_EVENT, receive) }
})
