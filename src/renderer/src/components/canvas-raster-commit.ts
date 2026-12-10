import type { CanvasDragState as DragState } from '@/core/canvas-input-contracts'
import { shouldPreserveLineAnchorAfterNoopDrag } from '@/core/canvas-input-preview'
import { getRasterStrokeAnchorBaseline } from '@/core/raster-stroke-patches'
import { mergePixelEdits } from '@/core/history'
import { brushEditParent } from '@/core/tools-pixel-edit-state'
import { useWorkspace, type DocumentSession } from '@/store/workspace'
import type { CanvasCompositeCache } from './canvas-composite-cache'
import type { LineAnchorHistory } from './canvas-stage-helpers'

interface CommitPorts {
  t: (key: import('@/locales/contracts').TranslationKey) => string
  compositeCacheRef: React.RefObject<CanvasCompositeCache>
  lineAnchorHistoryRef: React.RefObject<LineAnchorHistory | null>
}

// A temporary pen eraser or tool shortcut may be released before asynchronous publication finishes.
export const workerStrokeSessions = new WeakMap<DragState, DocumentSession>()

export function commitCanvasRaster(drag: DragState, state: ReturnType<typeof useWorkspace.getState>, session: DocumentSession, ports: CommitPorts,
  durationMs = Math.max(1, Date.now() - (drag.startedAt ?? Date.now()))): void {
  const { t, compositeCacheRef, lineAnchorHistoryRef } = ports
  if (drag.kind === 'draw' && drag.edit) {
    const prefix = drag.perfectPixelCommittedEdit ?? brushEditParent(drag.edit)
    if (prefix) drag.edit = mergePixelEdits(prefix, drag.edit)
    const workerStroke = workerStrokeSessions.has(drag)
    const entry = state.commitPixelEdit(drag.edit, session.tool === 'eraser' ? t('canvas.history.eraser') : t('canvas.history.draw'), {
      stroke: true,
      durationMs
    }, workerStroke ? session.document.id : undefined)
    if (!entry) compositeCacheRef.current.clearLivePreview(session.document)
    else if (entry.invalidation?.kind === 'region' && (workerStroke || !session.perfectPixels)) {
      const committedSession = useWorkspace.getState().sessions.find(item => item.document.id === session.document.id)
      // Every raster segment queued its dirty strips. Retain that queue,
      // including the last sample that has not reached RAF yet, instead of
      // expanding all symmetric strokes into one large commit rectangle.
      if (committedSession) compositeCacheRef.current.retainLivePreview(session.document, entry.invalidation.frameId, committedSession.contentRevision)
    }
    if (workerStroke && (useWorkspace.getState().activeId !== session.document.id || session.document.activeLayerId !== drag.edit.layerId
      || session.document.animation?.activeFrameId !== drag.edit.frameId)) return
    const singlePoint = !drag.moved && drag.start.x === drag.last.x && drag.start.y === drag.last.y && Boolean(drag.path?.length)
    if (!shouldPreserveLineAnchorAfterNoopDrag(drag, Boolean(entry)))
      lineAnchorHistoryRef.current =
        entry && singlePoint
          ? {
              documentId: session.document.id,
              layerId: drag.edit.layerId,
              tool: session.tool === 'eraser' ? 'eraser' : 'pencil',
              point: { ...drag.last },
              entry,
              // The finished edit is no longer written. A shift-line that
              // extends this click makes its own writable baseline.
              get baseline() {
                const edit = drag.edit!
                if (!edit.strokePatches) return edit.before
                const layer = session.document.layers.find(candidate => candidate.id === edit.layerId)
                const baseline = layer ? getRasterStrokeAnchorBaseline(edit, layer) : edit.before
                Object.defineProperty(this, 'baseline', { value: baseline })
                return baseline
              },
              mergeWithNext: true
            }
          : null
    if (session.tool === 'eraser') state.setLastEraserPoint(drag.last)
    else state.setLastPencilPoint(drag.last)
  }
}
