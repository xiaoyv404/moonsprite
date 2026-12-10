import { expect, it, vi } from 'vitest'
import { CanvasInputState } from '@/core/canvas-input'
import { createCanvasPointerMove } from './canvas-pointer-move'

function setup() {
  const input = new CanvasInputState()
  const point = { x: 120, y: 80 }
  const session = { document: { id: 'marquee-test' }, tool: 'selection', selectionKind: 'rectangle', selectedGroupIds: [] }
  const moveMarquee = vi.fn(() => true)
  const adapt = vi.fn()
  const getCoalescedEvents = vi.fn(() => [])
  const ports = {
    inputRef: { current: input }, liveInputSession: () => session,
    canvasRef: { current: null }, liveViewRef: { current: { rotation: 0 } },
    pressureAdapterRef: { current: { adapt } }, tabletPreferences: {},
    activeLayer: { kind: 'raster' }, modifierActive: () => false,
    moveSymmetry: () => false, autoPanSelection: vi.fn(), updateCursor: vi.fn(),
    lineConnectionPreviewActive: () => false, localPoint: () => point,
    moveQuickSampling: () => false, selectionInput: { moveMarquee }
  } as unknown as Parameters<typeof createCanvasPointerMove>[0]
  const event = {
    nativeEvent: { getCoalescedEvents }, currentTarget: { style: {} },
    pointerType: 'pen', pointerId: 7, buttons: 1, clientX: 120, clientY: 80
  } as unknown as Parameters<ReturnType<typeof createCanvasPointerMove>>[0]
  return { input, point, ports, event, adapt, getCoalescedEvents, moveMarquee }
}

it('updates a pen marquee from the latest position without replaying pressure samples', () => {
  const { input, point, ports, event, adapt, getCoalescedEvents, moveMarquee } = setup()
  input.drag = { kind: 'marquee', start: { x: 0, y: 0 }, last: { x: 0, y: 0 } }
  expect(createCanvasPointerMove(ports)(event)).toBe('marquee')
  expect(moveMarquee).toHaveBeenCalledWith(expect.objectContaining({ drag: input.drag, point, event }))
  expect(input.drag.last).toEqual(point)
  expect(getCoalescedEvents).not.toHaveBeenCalled()
  expect(adapt).not.toHaveBeenCalled()
})

it('reports a pan before reading the paint session or pressure samples', () => {
  const { input, point, ports, event, getCoalescedEvents } = setup()
  input.drag = { kind: 'pan', start: point, last: point, startPan: point, startClient: point }
  const liveInputSession = vi.fn(ports.liveInputSession)
  const move = createCanvasPointerMove({ ...ports, liveInputSession, navigationInput: { ...ports.navigationInput, movePan: () => true } })
  expect(move(event)).toBe('pan')
  expect(liveInputSession).not.toHaveBeenCalled()
  expect(getCoalescedEvents).not.toHaveBeenCalled()
})

it('attributes a content drag to the handler that accepted it', () => {
  const { input, point, ports, event } = setup()
  input.drag = {
    kind: 'move-content', start: point, last: point,
    selectionStart: {}, tilemapSelectionMoveSource: {}
  } as NonNullable<typeof input.drag>
  const moveTileSelection = vi.fn(() => true)
  const moveContent = vi.fn(() => true)
  const move = createCanvasPointerMove({
    ...ports,
    tileInput: { ...ports.tileInput, moveTileSelection },
    transformInput: { ...ports.transformInput, moveContent }
  })
  expect(move(event)).toBe('move-tile-selection')
  expect(moveContent).not.toHaveBeenCalled()
  moveTileSelection.mockReturnValue(false)
  expect(move(event)).toBe('move-content')
  moveContent.mockReturnValue(false)
  expect(move(event)).toBe('unhandled-drag')
})
