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
import { createFrameHoverPreview, frameHoverTool } from './canvas-frame-hover'
import { DEFAULT_CHECKERBOARD_PREFERENCES } from '@/core/file-preferences'
import { createCanvasPreviewPixels } from './canvas-render-preview-pixels'
import { CanvasOverlayDamage } from './canvas-overlay-damage'
import { renderCanvasBrush } from './canvas-render-brush'
import { renderCanvasToolCursor } from './canvas-render-tool-cursor'
import { renderCanvasAirbrush } from './canvas-render-airbrush'
import { renderSelectionCursorPreview } from './canvas-render-selection-preview'
import { createCanvasSelectionPaths } from './canvas-render-selection-paths'
import { canvasAdaptiveContrast } from './canvas-adaptive-contrast'

vi.mock('./canvas-adaptive-contrast', () => ({ canvasAdaptiveContrast: vi.fn(() => '#fff') }))

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useWorkspace.setState({ sessions: [], activeId: null }) })

function prepareHover(session: ReturnType<typeof sessionFromDocument>, input: CanvasInputState, main = false) {
  const context = { save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(), clearRect: vi.fn(), fillStyle: '',
    lineWidth: 1, beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
    fillRect: vi.fn(function(this: { fillStyle: string }, ..._rect: number[]) { return this.fillStyle }) }
  const ctx = context as unknown as CanvasRenderingContext2D
  const document = session.document, layer = document.layers[0]
  const backdrop = window.document.createElement('canvas'); backdrop.style.cursor = 'none'
  const pixelPorts = { document, currentSession: session, currentActiveLayer: layer, context: main ? ctx : {} as CanvasRenderingContext2D,
    compositePointSamplerRef: { current: null }, compositeReplacementSamplerRef: { current: null },
    isolatedLayerMask: null, previewOriginX: 0, previewOriginY: 0, view: session.view, deviceScale: { x: 1, y: 1 },
    repeatCopies: [{ x: 0, y: 0, originX: 0, originY: 0, fromX: 0, fromY: 0, toX: document.width, toY: document.height }],
    checkerboard: DEFAULT_CHECKERBOARD_PREFERENCES }
  const pixels = createCanvasPreviewPixels(pixelPorts)
  const base = { ...pixelPorts, ...pixels, session, inputRef: { current: input }, canRenderToolPreview: true, brushPreviewMode: 'full' as const,
    fillKind: session.fillKind, symmetryCenter: { x: 64, y: 64 }, tilemapEditSelectionAtPoint: () => undefined, drag: null }
  const cursor = base as unknown as Parameters<typeof renderCanvasToolCursor>[0]
  const brush = { ...base, repeatedDocumentPointsAt: () => null, pointerOverCanvas: () => true, brushPreviewOverlaySupported: () => false,
    brushPatternOrigin: (p: { x: number; y: number }) => p, snapBrushPointToGrid: (p: { x: number; y: number }) => ({ ...p, x: p.x + 3 }),
    brushPreviewStackCacheRef: { current: null }, brushPreviewCompositeCacheRef: { current: null } } as unknown as Parameters<typeof renderCanvasBrush>[0]
  const airbrush = { ...base, repeatedDocumentPointsAt: () => null, activeTheme: { variables: {} }, gridSnapActive: true } as unknown as Parameters<typeof renderCanvasAirbrush>[0]
  const paths = createCanvasSelectionPaths({ ...base, cursorCanvas: backdrop } as unknown as Parameters<typeof createCanvasSelectionPaths>[0])
  const selection = { ...base, ...paths, repeatedDocumentPointsAt: () => null, selectionHitAt: (): import('@/core/canvas-input').SelectionHit => 'outside' }
  return { owner: createFrameHoverPreview(pixelPorts, cursor, brush, airbrush, selection, backdrop), context, ctx, backdrop, selection,
    reference() { renderCanvasToolCursor(cursor); renderCanvasBrush(brush); renderCanvasAirbrush(airbrush); renderSelectionCursorPreview(selection) } }
}

it.each([
  ['hand', 'status'], ['zoom', 'status'], ['rotate', 'status'], ['move', 'status'], ['text', 'status'],
  ['fill', 'overlay'], ['airbrush', 'overlay'], ['shape', 'overlay'], ['line', 'overlay'], ['selection', 'overlay'],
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
    brushPreviewMode: 'full', drawingBrushPreviewEnabled: true, requestBrushFrame: vi.fn() } as unknown as Parameters<typeof useCanvasBrushOverlay>[0]))
  if (frameHoverTool(session, 'full')) result.current.frameHoverRef.current = prepareHover(session, input).owner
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

it.each(['fill', 'shape', 'line', 'airbrush', 'selection'] as const)('matches %s main-frame geometry and colors, clearing prior damage', tool => {
  vi.stubGlobal('Path2D', undefined)
  const session = sessionFromDocument(createDocument('preview', 128, 128, 'rgba')), input = new CanvasInputState()
  Object.assign(session, { tool, fillKind: 'bucket', selectionKind: 'rectangle', airbrushScatterRadius: 4, brushSize: 5, primaryColor: { r: 155, g: 87, b: 3, a: 128 } })
  session.view.zoom = 2
  input.pointer.visible = true
  const reference = prepareHover(session, input, true), overlay = prepareHover(session, input), damage = new CanvasOverlayDamage()
  for (const x of [8, 26]) {
    input.pointer.point = { x, y: 16 }
    damage.clear(overlay.ctx, { width: 256, height: 256 })
    reference.reference()
    overlay.owner.draw(overlay.ctx, damage)
    if (tool === 'selection' || tool === 'airbrush') {
      expect(vi.mocked(canvasAdaptiveContrast).mock.lastCall?.[2]).toBe(overlay.backdrop)
      if (tool === 'airbrush') {
        expect(overlay.context.lineTo.mock.calls).toEqual(reference.context.lineTo.mock.calls)
        expect(overlay.context.stroke).toHaveBeenCalled()
      }
    }
    expect(overlay.context.fillRect.mock.calls).toEqual(reference.context.fillRect.mock.calls)
    expect(overlay.context.fillRect.mock.results).toEqual(reference.context.fillRect.mock.results)
    expect(overlay.context.fillRect.mock.calls.length).toBeGreaterThan(tool === 'line' ? 1 : 0)
    const [left, top, width, height] = overlay.context.clearRect.mock.lastCall as unknown as number[]
    if (x === 26) { expect(left).toBeLessThanOrEqual(16); expect(left + width).toBeGreaterThanOrEqual(18); expect(width).toBeLessThan(100); expect(top + height).toBeGreaterThanOrEqual(34) }
    overlay.context.fillRect.mockClear(); reference.context.fillRect.mockClear()
  }
  input.pointer.visible = false
  expect(overlay.owner.supports(session, input, session.view, 'full')).toBe(false)
  input.pointer.visible = true; input.drag = { kind: 'draw', start: input.pointer.point, last: input.pointer.point }
  expect(overlay.owner.supports(session, input, session.view, 'full')).toBe(false)
})

it('defers selection corners to a resize handle and clears the previous marks', () => {
  const session = sessionFromDocument(createDocument('selection', 128, 128, 'rgba')), input = new CanvasInputState()
  Object.assign(session, { tool: 'selection', selectionKind: 'rectangle', selection: { x: 4, y: 4, width: 8, height: 8 } })
  Object.assign(input.pointer, { visible: true, point: { x: 20, y: 20 } })
  const hover = prepareHover(session, input), damage = new CanvasOverlayDamage()
  hover.owner.draw(hover.ctx, damage)
  expect(hover.context.fillRect).toHaveBeenCalled()
  hover.selection.selectionHitAt = () => 'nw'
  hover.context.fillRect.mockClear(); damage.clear(hover.ctx, { width: 256, height: 256 }); hover.owner.draw(hover.ctx, damage)
  expect(hover.context.clearRect).toHaveBeenCalledOnce()
  expect(hover.context.fillRect).not.toHaveBeenCalled()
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
