import { describe, expect, it, vi } from 'vitest'
import { deferRasterHistory, enqueueRasterStroke, pendingRasterEditsDone } from '@/core/pending-solid-fill'
import { QueuedPointerInput, type CanvasPointerHandlers } from './queued-pointer-input'

function blocker(id: string) {
  let release!: () => void
  enqueueRasterStroke(id, {}, () => new Promise<void>(resolve => { release = resolve }))
  return release
}
function pointer(x = 0, canvas = { setPointerCapture: vi.fn() }) {
  const samples = [{ clientX: x - 1, clientY: 1, pressure: 0.25, timeStamp: 9, pointerType: 'pen' }]
  return { pointerId: 1, currentTarget: canvas, clientX: x, preventDefault: vi.fn(), nativeEvent: {
    clientX: x, clientY: 1, pressure: 0.5, timeStamp: 10, pointerType: 'pen', getCoalescedEvents: () => samples
  } } as unknown as React.PointerEvent<HTMLCanvasElement>
}
const invoke = (fn: () => void) => fn()

describe('queued canvas input', () => {
  it('holds real pointer capture and reserves completed gestures across panes and repeated pointer ids', async () => {
    const id = 'pane-reuse', release = blocker(id)
    const panes = [new QueuedPointerInput(), new QueuedPointerInput()]
    const canvas = { setPointerCapture: vi.fn() }
    const trace: string[] = []
    for (const [n, pane] of [panes[0], panes[1], panes[1]].entries()) {
      const down = pointer(1, canvas)
      const handlers: CanvasPointerHandlers = {
        down(event) {
          trace.push('down' + n)
          event.currentTarget.setPointerCapture(event.pointerId)
          expect(event.currentTarget.hasPointerCapture(event.pointerId)).toBe(true)
        },
        move(event) {
          expect(event.nativeEvent.getCoalescedEvents().map(p => [p.clientX, p.pressure, p.timeStamp])).toEqual([[3, 0.25, 9], [4, 0.5, 10]])
          trace.push('move' + n)
        },
        up() { enqueueRasterStroke(id, {}, async () => { await Promise.resolve(); trace.push('commit' + n) }) },
        cancel: vi.fn()
      }
      expect(pane.down(id, down, () => ({ valid: () => true, handlers, invoke }))).toBe(true)
      const move = pointer(4, canvas)
      pane.route('move', move)
      move.nativeEvent.getCoalescedEvents = () => []
      pane.route('up', pointer(5, canvas))
      Object.assign(down, { currentTarget: null })
    }
    expect(canvas.setPointerCapture).toHaveBeenCalledTimes(3)
    expect(trace).toEqual([])
    deferRasterHistory(id, () => { trace.push('undo') })
    const save = pendingRasterEditsDone(id)!.then(() => trace.push('save'))
    release()
    await save
    expect(trace).toEqual(['down0','move0','commit0','down1','move1','commit1','down2','move2','commit2','undo','save'])
    expect(canvas.setPointerCapture).toHaveBeenCalledTimes(3)
  })

  it('does not replay a canceled or retargeted press', async () => {
    const id = 'stale-press', release = blocker(id), pane = new QueuedPointerInput()
    const handlers = { down: vi.fn(), up: vi.fn(), move: vi.fn(), cancel: vi.fn() }
    pane.down(id, pointer(), () => ({ valid: () => true, handlers, invoke }))
    pane.route('cancel', pointer())
    pane.down(id, pointer(), () => ({ valid: () => false, handlers, invoke }))
    pane.route('up', pointer())
    release()
    await pendingRasterEditsDone(id)
    expect(handlers.down).not.toHaveBeenCalled()
  })

  it('keeps the reservation while a replayed contact is held, and releases it on blur', async () => {
    const id = 'held-press', release = blocker(id), pane = new QueuedPointerInput()
    const handlers = { down: vi.fn(), up: vi.fn(), move: vi.fn(), cancel: vi.fn() }
    pane.down(id, pointer(), () => ({ valid: () => true, handlers, invoke }))
    release()
    await vi.waitFor(() => expect(handlers.down).toHaveBeenCalledTimes(1))
    pane.route('move', pointer())
    expect(handlers.move).toHaveBeenCalledTimes(1)
    pane.cancelHeld()
    expect(pane.route('up', pointer())).toBe(true)
    expect(handlers.up).not.toHaveBeenCalled()
    expect(handlers.cancel).toHaveBeenCalledTimes(1)
    await pendingRasterEditsDone(id)
  })
})
