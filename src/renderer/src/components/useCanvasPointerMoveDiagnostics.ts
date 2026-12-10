import { useEffect, useRef } from 'react'
import type { DocumentSession } from '@/store/workspace'
import { createRuntimeLatencyReporter, runtimeEventStartTime } from '@/core/runtime-diagnostic-stages'
import { measureRuntimeDiagnostic, runtimeDiagnosticsActive } from '@/core/runtime-diagnostics'

type CanvasMove = React.PointerEvent<HTMLCanvasElement>

export function useCanvasPointerMoveDiagnostics(sessionForMove: () => DocumentSession, dispatch: (event: CanvasMove) => string) {
  const waits = useRef<ReturnType<typeof createRuntimeLatencyReporter> | null>(null)
  useEffect(() => () => waits.current?.flush(), [])
  return (event: CanvasMove): void => {
    const probe = window.__moonSpriteCanvasProbe
    const diagnostics = runtimeDiagnosticsActive()
    if (!diagnostics && !probe?.recordInput) { dispatch(event); return }
    const enteredAt = performance.now()
    try {
      if (!diagnostics) { dispatch(event); return }
      const eventStart = runtimeEventStartTime(event.timeStamp)
      let operation = 'dispatch-error'
      const detail = () => {
        const session = sessionForMove()
        return {
          operation, documentId: session.document.id, layerId: session.document.activeLayerId,
          tool: session.tool, inkMode: session.tool === 'eraser' ? 'simple' : session.inkMode,
          brushShape: session.brushShape, brushSize: session.brushSize, pointerType: event.pointerType,
          buttons: event.buttons, inputWaitMs: eventStart === null ? null : Math.round(Math.max(0, enteredAt - eventStart) * 10) / 10
        }
      }
      try {
        measureRuntimeDiagnostic('canvas.pointer-move', () => { operation = dispatch(event) }, detail,
          context => `${context.operation}/${context.inkMode}`)
      } finally {
        waits.current ??= createRuntimeLatencyReporter('canvas.input.wait')
        waits.current.record(eventStart, () => ({ ...detail(), input: 'pointer-move' }), enteredAt)
      }
    } finally { probe?.recordInput?.('pointer-move', performance.now() - enteredAt) }
  }
}
