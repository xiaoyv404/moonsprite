import { useEffect, useState, type RefObject } from 'react'
import { enqueueRasterGesture, hasPendingRasterStroke, hasPendingRasterSelection } from '@/core/pending-solid-fill'
import { useWorkspace, type DocumentSession } from '@/store/workspace'
import { shareCanvasToolSettings } from './canvas-stage-helpers'
import { withCanvasReplay } from './canvas-replay-context'
import { QueuedPointerInput, type CanvasPointerHandlers } from './queued-pointer-input'

export function useQueuedCanvasPointers(id: string, readInputSession: () => DocumentSession,
  replaySession: RefObject<DocumentSession | null>, geometry: () => { bounds: DOMRect; size: { width: number; height: number }; view: DocumentSession['view'] }, handlers: CanvasPointerHandlers,
  lostCapture: React.PointerEventHandler<HTMLCanvasElement>, doubleClick: React.MouseEventHandler<HTMLCanvasElement>) {
  const [queuedInput] = useState(() => new QueuedPointerInput())
  useEffect(() => {
    const cancel = () => queuedInput.cancelHeld()
    const hide = () => { if (document.hidden) cancel() }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') cancel() }
    window.addEventListener('blur', cancel)
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('keydown', escape, true)
    return () => {
      window.removeEventListener('blur', cancel)
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('keydown', escape, true)
      queuedInput.dispose()
    }
  }, [queuedInput, id])
  const capture = () => {
    let captured = { ...readInputSession() }
    const viewport = geometry()
    let resolveSelection = hasPendingRasterSelection(id)
    let layerId = captured.document.activeLayerId
    let frameId = captured.document.animation?.activeFrameId
    return {
      valid: (released: boolean) => {
        const state = useWorkspace.getState()
        const current = state.sessions.find(item => item.document.id === id)
        if (!current || current.document !== captured.document || (!released && state.activeId !== id)) return false
        if (resolveSelection) {
          captured = shareCanvasToolSettings(current, captured)
          layerId = current.document.activeLayerId
          frameId = current.document.animation?.activeFrameId
          resolveSelection = false
        }
        return current.document.activeLayerId === layerId &&
          current.document.animation?.activeFrameId === frameId && current.activeLayerMaskId === captured.activeLayerMaskId
      },
      handlers,
      invoke: (callback: () => void, released: boolean) => {
        replaySession.current = captured
        try { withCanvasReplay({ ...viewport, documentId: id, released }, callback) } finally { replaySession.current = null }
      }
    }
  }
  const onCanvasPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (useWorkspace.getState().activeId === id && queuedInput.down(id, event, capture)) return
    handlers.down(event)
  }
  type Pointer = React.PointerEvent<HTMLCanvasElement>
  return {
    onPointerDown: onCanvasPointerDown,
    onDoubleClick(event: React.MouseEvent<HTMLCanvasElement>) {
      if (!hasPendingRasterStroke(id)) { doubleClick(event); return }
      const target = capture()
      const canvas = event.currentTarget
      const saved = Object.assign(Object.create(event), { currentTarget: canvas })
      enqueueRasterGesture(id, queuedInput, (_signal, dispatch) => {
        if (canvas.isConnected && target.valid(true)) dispatch(() => target.invoke(() => doubleClick(saved), true))
      })
    },
    onPointerMove(event: Pointer) { if (!queuedInput.route('move', event)) handlers.move(event) },
    onPointerUp(event: Pointer) { if (!queuedInput.route('up', event)) handlers.up(event) },
    onPointerCancel(event: Pointer) { if (!queuedInput.route('cancel', event)) handlers.cancel(event) },
    onLostPointerCapture(event: Pointer) { if (!queuedInput.route('cancel', event)) lostCapture(event) }
  }
}
