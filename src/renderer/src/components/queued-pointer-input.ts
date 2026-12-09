import { enqueueRasterGesture, hasPendingRasterStroke, markRasterInputReleased } from '@/core/pending-solid-fill'
import { coalescedPointerClientPoints } from '@/core/canvas-input-pointer'

type Pointer = React.PointerEvent<HTMLCanvasElement>
type Phase = 'down' | 'move' | 'up' | 'cancel'
export type CanvasPointerHandlers = Record<Phase, (event: Pointer) => void>

// React clears currentTarget after dispatch. Keep the native sample train while
// it is available, and separate replayed capture requests from the browser's
// capture of a physical pointer (whose ID may already have been reused).
function replaySurface(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const captures = new Set<number>()
  return new Proxy(canvas, {
    get(target, key) {
      if (key === 'focus') return () => {}
      if (key === 'setPointerCapture') return (id: number) => captures.add(id)
      if (key === 'releasePointerCapture') return (id: number) => captures.delete(id)
      if (key === 'hasPointerCapture') return (id: number) => captures.has(id)
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
    set(target, key, value) { return Reflect.set(target, key, value, target) }
  })
}

function snapshot(event: Pointer, surface: HTMLCanvasElement, phase: Phase): Pointer {
  const native = event.nativeEvent
  const points = phase === 'move' ? coalescedPointerClientPoints(native) : []
  const nativeEvent = new Proxy(native, {
    get(target, key) {
      if (key === 'getCoalescedEvents') return () => points
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  return Object.assign(Object.create(event), { currentTarget: surface, nativeEvent })
}

interface BufferedPointer {
  packet(phase: Phase, event: Pointer): void
  cancel(): void
}

/** One instance per pane. Only presses behind an unfinished raster stroke enter here. */
export class QueuedPointerInput {
  private readonly contacts = new Map<number, BufferedPointer>()
  private readonly reservations = new Set<BufferedPointer>()

  down(id: string, event: Pointer, prepare: () => { valid: (released: boolean) => boolean; handlers: CanvasPointerHandlers; invoke: (callback: () => void, released: boolean) => void }): boolean {
    if (!hasPendingRasterStroke(id)) return false
    const pointerId = event.pointerId
    const canvas = event.currentTarget
    const { valid, handlers, invoke } = prepare()
    const surface = replaySurface(canvas)
    let latest = snapshot(event, surface, 'down')
    const packets: Array<[Phase, Pointer]> = [['down', latest]]
    let dispatch: (<T>(action: () => T) => T) | undefined
    let reservation: AbortController | undefined
    let released = false
    let started = false
    let done = false
    let finish!: () => void
    const completed = new Promise<void>(resolve => { finish = resolve })
    const settle = () => {
      done = true
      packets.length = 0
      this.reservations.delete(contact)
      finish()
    }
    const cancel = () => {
      if (done) return
      try { if (started) dispatch?.(() => invoke(() => handlers.cancel(latest), released)) }
      finally { settle() }
    }
    const deliver = (phase: Phase, packet: Pointer) => {
      if (done || !dispatch) return
      if (!valid(released)) { cancel(); return }
      try {
        started = true
        dispatch(() => invoke(() => handlers[phase](packet), released))
        if (phase === 'up' || phase === 'cancel') settle()
      } catch (error) { cancel(); throw error }
    }
    const contact: BufferedPointer = {
      cancel,
      packet: (phase, raw) => {
        if (done) return
        if (phase === 'up') { released = true; markRasterInputReleased(reservation) }
        latest = snapshot(raw, surface, phase)
        if (phase === 'cancel') cancel()
        else if (dispatch) deliver(phase, latest)
        else packets.push([phase, latest])
      }
    }
    canvas.setPointerCapture(pointerId)
    event.preventDefault()
    this.contacts.set(pointerId, contact)
    this.reservations.add(contact)
    reservation = enqueueRasterGesture(id, this, async (signal, run) => {
      dispatch = run
      signal.addEventListener('abort', cancel, { once: true })
      try {
        for (const [phase, packet] of packets.splice(0)) deliver(phase, packet)
        await completed
      } finally { signal.removeEventListener('abort', cancel) }
    })
    return true
  }

  route(phase: Exclude<Phase, 'down'>, event: Pointer): boolean {
    const contact = this.contacts.get(event.pointerId)
    if (!contact) return false
    if (phase !== 'move') this.contacts.delete(event.pointerId)
    contact.packet(phase, event)
    return true
  }

  cancelHeld(): void {
    for (const contact of this.contacts.values()) contact.cancel()
    // Continue consuming this physical contact until its release.
  }

  dispose(): void {
    for (const contact of this.reservations) contact.cancel()
    this.contacts.clear()
  }
}
