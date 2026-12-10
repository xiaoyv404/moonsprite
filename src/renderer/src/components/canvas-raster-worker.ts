import type { RasterLayer } from '@shared/types-layer'
import type { SelectionRect } from '@shared/types-selection'
import type { CanvasDragState, CanvasPoint } from '@/core/canvas-input'
import { startAsyncRasterStroke, type AsyncRasterStroke } from '@/core/async-raster-stroke'
import { createRasterStrokeEdit } from '@/core/async-raster-stroke-edit'
import { prepareRasterStrokePublication } from '@/core/raster-stroke-patches'
import type { RasterStrokeConfig } from '@/core/raster-stroke-worker-protocol'
import { getLayerContentRevision, isLayerEffectivelyLocked, isLayerEffectivelyVisible } from '@/core/document-model'
import { rasterStorageIdentity } from '@/core/runtime-raster'
import { enqueueRasterStroke, markRasterInputReleased } from '@/core/pending-solid-fill'
import { useWorkspace, type DocumentSession } from '@/store/workspace'
import { isReleasedCanvasReplay } from './canvas-replay-context'
import { rememberPaintedDrag } from './canvas-recent-colors'

export function canStartCanvasRasterWorker(session: DocumentSession, layer: RasterLayer): boolean {
  const doc = session.document, selection = session.selection
  const supportedMask = !selection?.mask || ([selection.x, selection.y, selection.width, selection.height].every(Number.isSafeInteger)
    && selection.mask.length === selection.width * selection.height)
  return supportedMask && typeof Worker !== 'undefined' && (session.tool === 'pencil' || session.tool === 'eraser')
    && (session.tool === 'eraser' || session.inkMode === 'simple' || session.inkMode === 'copy-alpha-color' || session.inkMode === 'lock-alpha')
    && !session.perfectPixels && !session.activeLayerMaskId && !session.pendingPaste && !session.freeTransformActive
    && !session.animationPlaying && (session.view.tileRepeatMode ?? 'off') === 'off'
    && Object.values(session.brushDynamics.effects).every(effect => !effect.sensor)
    && doc.colorMode === 'rgba' && (!doc.pixelFormat || doc.pixelFormat === 'rgba32') && layer.format === 'rgba'
    && !layer.kind && !layer.background && !layer.linkedContentId && doc.activeLayerId === layer.id && !isLayerEffectivelyLocked(doc, layer)
    && [layer.width, layer.height, layer.offsetX, layer.offsetY].every(Number.isSafeInteger) && layer.width * layer.height <= 2 ** 32
    && layer.offsetX <= 0 && layer.offsetY <= 0 && layer.offsetX + layer.width >= doc.width && layer.offsetY + layer.height >= doc.height
}

interface CanvasRasterWorker {
  append(points: CanvasPoint[]): void
  finish(commit: () => void): void
  cancel(): void
}
const strokes = new WeakMap<CanvasDragState, CanvasRasterWorker>()
export function canvasRasterWorkerFor(drag: CanvasDragState | null): CanvasRasterWorker | undefined {
  return drag ? strokes.get(drag) : undefined
}

export function startCanvasRasterWorker(session: DocumentSession, layer: RasterLayer, drag: CanvasDragState,
  owner: object, config: RasterStrokeConfig, invalidate: (rect: SelectionRect) => void): void {
  const doc = session.document, frame = doc.animation?.activeFrameId
  const { width, height, offsetX, offsetY } = layer
  let worker: AsyncRasterStroke | undefined
  let commit: (() => void) | undefined
  const waiting: CanvasPoint[] = []
  let cancelled = false
  let rollback: (() => void) | undefined
  let controller: AbortController | undefined
  const currentSession = () => {
    const state = useWorkspace.getState()
    return commit || state.activeId === doc.id || isReleasedCanvasReplay(doc.id) ? state.sessions.find(s => s.document === doc) : undefined
  }
  const targetCurrent = () => {
    const live = currentSession()
    return live && doc.activeLayerId === layer.id && doc.layers.includes(layer) && doc.animation?.activeFrameId === frame
      && doc.width === config.width && doc.height === config.height && layer.width === width && layer.height === height
      && layer.offsetX === offsetX && layer.offsetY === offsetY && !isLayerEffectivelyLocked(doc, layer) && isLayerEffectivelyVisible(doc, layer)
      && !live.activeLayerMaskId && !live.pendingPaste && !live.freeTransformActive && live.selection === session.selection && !live.animationPlaying
  }
  const stroke: CanvasRasterWorker = {
    append(points) {
      if (cancelled || commit) return
      if (worker) worker.append(points)
      else for (const point of points) waiting.push(point)
    },
    finish(onComplete) {
      if (cancelled || commit) return
      commit = onComplete
      markRasterInputReleased(controller)
      if (worker) void worker.finish().catch(() => {}) // done below owns errors
    },
    cancel() {
      if (cancelled) return
      cancelled = true
      controller?.abort()
      worker?.cancel()
      rollback?.()
      waiting.length = 0
      unsubscribe()
    }
  }
  strokes.set(drag, stroke)
  let current = targetCurrent
  const unsubscribe = useWorkspace.subscribe(() => { if (!current()) stroke.cancel() })
  controller = enqueueRasterStroke(doc.id, owner, async signal => {
    if (cancelled || !targetCurrent()) { stroke.cancel(); return }
    const revision = currentSession()!.contentRevision, history = session.history.revision
    let storage = rasterStorageIdentity(layer), rasterRevision = getLayerContentRevision(layer)
    current = () => targetCurrent() && currentSession()?.contentRevision === revision && session.history.revision === history
      && rasterStorageIdentity(layer) === storage && getLayerContentRevision(layer) === rasterRevision
    signal.addEventListener('abort', stroke.cancel, { once: true })
    try {
      const preparing = prepareRasterStrokePublication(layer, signal, () => Boolean(current()))
      if (preparing) {
        await preparing
        storage = rasterStorageIdentity(layer)
        rasterRevision = getLayerContentRevision(layer)
        if (cancelled || signal.aborted || !current()) { stroke.cancel(); return }
      }
      const journal = createRasterStrokeEdit(doc, layer, drag.edit!)
      const dirty: SelectionRect[] = []
      rollback = () => {
        if (!dirty.length) return
        journal.rollback()
        for (const rect of dirty) invalidate(rect)
        dirty.length = 0
      }
      worker = startAsyncRasterStroke({ documentId: doc.id, layer, config, selectionMask: session.selection?.mask, point: drag.start, signal, onPatch(points, rect) {
        if (cancelled || !current()) { stroke.cancel(); return }
        dirty.push(rect)
        journal.apply(points, rect)
        storage = rasterStorageIdentity(layer)
        rasterRevision = getLayerContentRevision(layer)
        invalidate(rect)
        rememberPaintedDrag(drag, session.tool)
      } })
      if (waiting.length) { worker.append(waiting); waiting.length = 0 }
      if (commit) void worker.finish().catch(() => {})
      await worker.done
      if (!cancelled && current() && commit) {
        unsubscribe() // The history commit changes the revision observed above.
        commit()
      } else stroke.cancel()
    } catch (error) {
      if (!cancelled) { stroke.cancel(); throw error }
    } finally {
      signal.removeEventListener('abort', stroke.cancel)
      unsubscribe()
      worker = undefined
      rollback = undefined
      commit = undefined
      cancelled = true
    }
  }, error => useWorkspace.getState().setMessage(error instanceof Error ? error.message : String(error)))
}
