import { isReleasedCanvasReplay } from './canvas-replay-context'
import type { RasterLayer, RgbaLayer } from '@shared/types-layer'
import type { RgbaColor } from '@shared/types-color'
import type { CanvasPoint } from '@/core/canvas-input-contracts'
import { requestSolidFill } from '@/core/async-solid-fill'
import { getLayerContentRevision, isLayerEffectivelyLocked } from '@/core/document-model'
import { beginPixelEdit, preparePixelEdit, type PixelEdit } from '@/core/history'
import { cancelPendingSolidFills, enqueueSolidFill } from '@/core/pending-solid-fill'
import { floodFill } from '@/core/tools-fill'
import { packColor } from '@/core/raster'
import { withPackedRasterEdit } from '@/core/raster-packed-edit'
import { surfacePixelsMaterialized } from '@/core/runtime-raster'
import { hasSymmetry } from '@/core/symmetry'
import { useWorkspace, type DocumentSession } from '@/store/workspace'

export function canComputeSolidFill(session: DocumentSession, layer: RasterLayer, color: RgbaColor, point: CanvasPoint): layer is RgbaLayer {
  const doc = session.document
  return typeof Worker !== 'undefined' && session.fillMode === 'contiguous' && session.fillReference === 'current-layer'
    && session.fillConnectivity === 4 && session.fillTolerance === 0 && !session.fillGapClosing && !hasSymmetry(session.symmetryAxes)
    && !session.selection && !session.activeLayerMaskId && !session.freeTransformActive && !session.pendingPaste && !session.animationPlaying
    && doc.colorMode === 'rgba' && (!doc.pixelFormat || doc.pixelFormat === 'rgba32') && layer.format === 'rgba'
    && !layer.kind && !layer.background && !layer.linkedContentId && doc.activeLayerId === layer.id && !isLayerEffectivelyLocked(doc, layer)
    && layer.width === doc.width && layer.height === doc.height && layer.offsetX === 0 && layer.offsetY === 0
    && layer.width * layer.height >= 512 * 512 && surfacePixelsMaterialized(layer) && layer.pixels.length === layer.width * layer.height * 4
    && (color.a === 255 || color.a === 0) && Number.isInteger(point.x) && Number.isInteger(point.y)
    && point.x >= 0 && point.y >= 0 && point.x < layer.width && point.y < layer.height
}

export function startCanvasSolidFill(session: DocumentSession, layer: RgbaLayer, color: RgbaColor, point: CanvasPoint, owner: object,
  complete: (edit: PixelEdit | null) => void): AbortController {
  const doc = session.document
  const releasedReplay = isReleasedCanvasReplay(doc.id)
  const frame = doc.animation?.activeFrameId
  const { width, height } = layer
  return enqueueSolidFill(doc.id, owner, async signal => {
    if (!surfacePixelsMaterialized(layer)) { cancelPendingSolidFills(doc.id); return }
    const pixels = layer.pixels
    const rasterRevision = getLayerContentRevision(layer)
    const historyRevision = session.history.revision
    const currentSession = () => {
      const state = useWorkspace.getState()
      return releasedReplay || state.activeId === doc.id ? state.sessions.find(item => item.document === doc) : undefined
    }
    const contentRevision = currentSession()?.contentRevision
    const current = () => {
      const live = currentSession()
      return live && !signal.aborted && live.contentRevision === contentRevision && live.history.revision === historyRevision
        && doc.animation?.activeFrameId === frame && doc.width === width && doc.height === height && !live.animationPlaying
        && doc.activeLayerId === layer.id && doc.layers.includes(layer) && !live.activeLayerMaskId && !live.selection && !live.freeTransformActive && !live.pendingPaste
        && doc.colorMode === 'rgba' && (!doc.pixelFormat || doc.pixelFormat === 'rgba32') && !layer.kind && !layer.background && !layer.linkedContentId
        && layer.width === width && layer.height === height && !layer.offsetX && !layer.offsetY && !isLayerEffectivelyLocked(doc, layer)
        && surfacePixelsMaterialized(layer) && layer.pixels === pixels && getLayerContentRevision(layer) === rasterRevision
    }
    if (!current()) { cancelPendingSolidFills(doc.id); return }
    // Observe transitions too: switching frames/tabs and immediately switching back
    // cannot restore the authority of an old worker response.
    const unsubscribe = useWorkspace.subscribe(() => { if (!signal.aborted && !current()) cancelPendingSolidFills(doc.id) })
    let result: Awaited<ReturnType<typeof requestSolidFill>>
    try {
      const probe = window.__moonSpriteCanvasProbe
      const started = probe?.recordOperationStage ? performance.now() : 0
      result = await requestSolidFill({ pixels, width, height, x: point.x, y: point.y, after: packColor(color) }, signal)
      probe?.recordOperationStage?.('bucket.worker-roundtrip', performance.now() - started, { sourcePixels: width * height })
    } catch {
      unsubscribe()
      if (current()) complete(floodFill(doc, layer, point.x, point.y, color))
      else if (!signal.aborted) cancelPendingSolidFills(doc.id)
      return
    }
    unsubscribe()
    if (!current()) { if (!signal.aborted) cancelPendingSolidFills(doc.id); return }
    if (!result) { complete(null); return }
    const edit = beginPixelEdit(layer.id)
    preparePixelEdit(doc, edit)
    const { runs, before, after, dirtyRect } = result
    edit.dirtyRect = dirtyRect
    const historyRuns: NonNullable<PixelEdit['runs']> = []
    withPackedRasterEdit(layer, raster => {
      for (let i = 0; i < runs.length; i += 2) {
        const index = runs[i], length = runs[i + 1]
        raster.fillRow(index, length, after)
        historyRuns.push({ index, length, before, after })
      }
    })
    edit.runs = historyRuns
    complete(edit)
  }, error => useWorkspace.getState().setMessage(error instanceof Error ? error.message : String(error)))
}
