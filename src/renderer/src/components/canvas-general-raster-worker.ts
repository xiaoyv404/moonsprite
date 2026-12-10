import type { RasterLayer } from '@shared/types-layer'
import type { SelectionRect } from '@shared/types-selection'
import type { CanvasDragState, CanvasPoint, PointerClientPoint } from '@/core/canvas-input'
import { getLayerContentRevision, getLayerStorageOrigin, isLayerEffectivelyLocked, isLayerEffectivelyVisible, setLayerStorageOrigin } from '@/core/document-model'
import { enqueueRasterStroke, markRasterInputReleased } from '@/core/pending-solid-fill'
import { rasterStorageIdentity, shareRasterSurface } from '@/core/runtime-raster'
import { prepareRasterStrokePublication, publishRasterStrokePatch, rollbackRasterStrokePatches } from '@/core/raster-stroke-patches'
import { sendGeneralRasterSelection, sendGeneralRasterSnapshot, transferableStrokeImage } from '@/core/general-raster-stroke-snapshot'
import { recordRuntimeDiagnostic, runtimeDiagnosticsActive } from '@/core/runtime-diagnostics'
import { useWorkspace, type DocumentSession } from '@/store/workspace'
import type { StrokePreferences } from './canvas-stroke-brush'
import type { StrokeGeometry } from './canvas-raster-stroke-diagnostics'
import { generalRasterSettings, layerGeometry, type GeneralStrokeMove, type GeneralStrokeReply, type GeneralStrokeRequest } from './canvas-general-raster-worker-protocol'
import { isReleasedCanvasReplay } from './canvas-replay-context'
import { rememberPaintedDrag } from './canvas-recent-colors'
import { StrokeFrameBudget } from './raster-stroke-frame-budget'
import { RELEASE_SAMPLES_PER_MOVE, takeStrokeSamples } from './canvas-general-raster-worker-batch'
import { summarizeInputLag } from '@/core/async-raster-stroke'

export function canStartCanvasGeneralRasterWorker(session: DocumentSession, layer: RasterLayer): boolean {
  const doc = session.document
  return typeof Worker !== 'undefined' && (session.tool === 'pencil' || session.tool === 'eraser') && doc.colorMode === 'rgba'
    && (!doc.pixelFormat || doc.pixelFormat === 'rgba32') && layer.format === 'rgba' && !layer.kind && !layer.background && !layer.linkedContentId
    && !session.activeLayerMaskId && !session.animationPlaying && !session.pendingPaste && !session.freeTransformActive
    && doc.activeLayerId === layer.id && doc.layers.includes(layer) && !isLayerEffectivelyLocked(doc, layer) && isLayerEffectivelyVisible(doc, layer)
}
interface Gesture {
  move(previous: CanvasPoint, pointerType: string, samples: readonly PointerClientPoint[], geometry: StrokeGeometry): void
  finish(commit: () => void): void
  cancel(): void
}
const gestures = new WeakMap<CanvasDragState, Gesture>()
export const canvasGeneralRasterWorkerFor = (drag: CanvasDragState | null) => drag ? gestures.get(drag) : undefined
interface Mirror { worker: Worker; storage: object; revision: number; width: number; height: number; timer: ReturnType<typeof setTimeout> }
// Only one idle full-layer mirror is retained across documents. Active strokes own their workers.
let idle: { layer: RasterLayer; entry: Mirror; unsubscribe: () => void } | undefined
function releaseIdle(keepWorker = false) {
  if (!idle) return
  clearTimeout(idle.entry.timer)
  idle.unsubscribe()
  if (!keepWorker) idle.entry.worker.terminate()
  idle = undefined
}
const abortError = () => new DOMException('Raster gesture cancelled', 'AbortError')

export function startCanvasGeneralRasterWorker(session: DocumentSession, layer: RasterLayer, drag: CanvasDragState, owner: object,
  preferences: StrokePreferences, invalidate: (rect: SelectionRect) => void): void {
  const doc = session.document, frame = doc.animation?.activeFrameId, selection = session.selection, edit = drag.edit!
  const { id, width, height, pixelFormat } = doc
  const start = { document: { id, width, height, pixelFormat }, settings: generalRasterSettings(session),
    layer: { ...layerGeometry(layer), id: layer.id, origin: getLayerStorageOrigin(layer) }, maskLength: selection?.mask?.length ?? 0,
    drag: { ...drag, edit: undefined, tilemapEditSelection: undefined },
    preferences: { tablet: preferences.tablet, isoView: preferences.isoView, gridAlignmentEnabled: preferences.gridAlignmentEnabled, optimizedRotationEnabled: preferences.optimizedRotationEnabled } }
  const continuous = !!drag.isoAlignedStroke && (!!drag.isoGridPointer || (session.view.isoViewEnabled === true && preferences.isoView.snapToGrid))
  let active = true, ready = false, commit: (() => void) | undefined, controller: AbortController | undefined
  let rollback: (() => void) | undefined, abort: (() => void) | undefined, pump: (() => void) | undefined
  const moves: GeneralStrokeMove[] = []
  let nextMove = 0
  // Size each move from the frames this display is actually achieving and the
  // time publishing one patch recently took per sample, instead of a fixed count.
  const budget = new StrokeFrameBudget()
  let frameHandle = 0, publishMs = 0, moveSamples = 0, msPerSample = 0
  const sampleFrames = (now: number) => { budget.observe(now); if (active) frameHandle = requestAnimationFrame(sampleFrames) }
  frameHandle = requestAnimationFrame(sampleFrames)
  const profile = runtimeDiagnosticsActive(), started = profile ? performance.now() : 0
  let patchCount = 0, samples = 1, maxPublicationMs = 0, releaseAt: number | undefined, firstPatchAt: number | undefined
  // Input batch timestamps pair with published patches in arrival order.
  const inputAt: number[] = [], inputLagMs: number[] = []
  let heldMs: number | undefined
  const stroke: Gesture = {
    move(_previous, pointerType, pointerSamples, geometry) {
      if (!active || commit) return
      if (profile) samples += pointerSamples.length
      moves.push({ pointerType, samples: pointerSamples.map(sample => ({ sample,
        points: geometry.documentPointsAt(sample.clientX, sample.clientY, continuous, true) })) })
      pump?.()
    },
    finish(onComplete) { if (active && !commit) { if (profile) { releaseAt = performance.now(); heldMs = releaseAt - started } commit = onComplete; markRasterInputReleased(controller); pump?.() } },
    cancel() { if (active) { active = false; controller?.abort(); abort?.(); rollback?.(); unsubscribe() } }
  }
  gestures.set(drag, stroke)
  const liveSession = () => (commit || isReleasedCanvasReplay(id) || useWorkspace.getState().activeId === id) ? useWorkspace.getState().sessions.find(s => s.document === doc) : undefined
  const target = () => {
    const live = liveSession()
    return !!live && live.selection === selection && doc.width === width && doc.height === height && doc.animation?.activeFrameId === frame &&
      !live.activeLayerMaskId && !live.pendingPaste && !live.freeTransformActive && !live.animationPlaying && !layer.linkedContentId &&
      doc.activeLayerId === layer.id && doc.layers.includes(layer) && !isLayerEffectivelyLocked(doc, layer) && isLayerEffectivelyVisible(doc, layer)
  }
  let current = target
  const unsubscribe = useWorkspace.subscribe(() => { if (!current()) stroke.cancel() })
  controller = enqueueRasterStroke(id, owner, async signal => {
    if (!active || !target()) { stroke.cancel(); return }
    const revision = liveSession()!.contentRevision, historyRevision = session.history.revision
    let storage = rasterStorageIdentity(layer), revisionOfLayer = getLayerContentRevision(layer), geometry = layerGeometry(layer)
    current = () => target() && liveSession()?.contentRevision === revision && session.history.revision === historyRevision &&
      storage === rasterStorageIdentity(layer) && revisionOfLayer === getLayerContentRevision(layer) &&
      layer.width === geometry.width && layer.height === geometry.height && layer.offsetX === geometry.offsetX && layer.offsetY === geometry.offsetY
    const preparation = prepareRasterStrokePublication(layer, signal, current)
    if (preparation) {
      try { await preparation } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') { stroke.cancel(); return }
        throw error
      }
      storage = rasterStorageIdentity(layer); revisionOfLayer = getLayerContentRevision(layer)
      if (!active || signal.aborted || !current()) { stroke.cancel(); return }
    }
    let alias = shareRasterSurface(layer), origin = getLayerStorageOrigin(layer)
    start.layer = { ...geometry, id: layer.id, origin }
    const dirtyTiles = new Map<string, SelectionRect>()
    rollback = () => {
      rollbackRasterStrokePatches(alias, edit, origin)
      for (const rect of dirtyTiles.values()) invalidate(rect)
      dirtyTiles.clear()
    }
    const cached = idle?.layer === layer ? idle.entry : undefined
    releaseIdle(!!cached)
    let worker: Worker
    try { worker = cached?.worker ?? new Worker(new URL('../workers/general-raster-stroke.worker.ts', import.meta.url), { type: 'module', name: 'moonsprite-general-raster-stroke' }) }
    catch (error) { active = false; unsubscribe(); moves.length = 0; throw error }
    const reuse = cached?.storage === storage && cached.revision === revisionOfLayer && cached.width === layer.width && cached.height === layer.height
    const post = (message: GeneralStrokeRequest, transfer: Transferable[] = []) => {
      try { worker.postMessage(message, transfer) } catch (error) { reject(error) }
    }
    let settle!: () => void, reject!: (error: unknown) => void
    const done = new Promise<void>((yes, no) => { settle = yes; reject = no })
    // Snapshot transmission may yield while an error/cancellation is in flight.
    void done.catch(() => {})
    abort = () => reject(abortError())
    signal.addEventListener('abort', abort, { once: true })
    pump = () => {
      if (!ready || !active) return
      if (nextMove < moves.length) {
        ready = false
        // After a stalled frame one event can carry hundreds of coalesced points.
        // While the pointer is down send only what fits the current frame budget so
        // the reply arrives soon. Once it is released nothing waits on latency: the
        // backlog must not cost one animation frame per sample.
        const batch = takeStrokeSamples(moves, nextMove, commit ? RELEASE_SAMPLES_PER_MOVE : budget.samplesPerMove(msPerSample))
        if (!batch) return
        if (batch.remainder) moves[batch.nextMove - 1] = batch.remainder
        nextMove = batch.nextMove
        post({ type: 'move', move: { pointerType: batch.pointerType, samples: batch.samples } })
        if (nextMove === moves.length || (nextMove >= 1024 && nextMove * 2 >= moves.length)) {
          moves.splice(0, nextMove); nextMove = 0
        }
        if (profile) inputAt.push(performance.now())
        publishMs = 0
        moveSamples = batch.samples.length
      }
      else if (commit) { ready = false; post({ type: 'finish' }) }
    }
    worker.onerror = event => reject(new Error(event.message || 'Raster worker failed'))
    worker.onmessageerror = () => reject(new Error('Raster worker message could not be decoded'))
    worker.onmessage = ({ data }: MessageEvent<GeneralStrokeReply>) => {
      try {
        if (!active || !current() || signal.aborted) { reject(abortError()); return }
        switch (data.type) {
          case 'error': throw new Error(data.message)
          case 'finished':
            if (data.unchanged) { delete edit.strokePatches; delete edit.dirtyRect }
            settle(); break
          case 'expanded':
            if (layer.format !== 'rgba' || data.pixels.length !== data.geometry.width * data.geometry.height * 4) throw Error('Invalid expanded raster')
            Object.assign(layer, data.geometry)
            layer.pixels = data.pixels
            delete layer.runtimeRaster
            setLayerStorageOrigin(layer, data.origin)
            geometry = data.geometry; alias = shareRasterSurface(layer); origin = data.origin
            storage = rasterStorageIdentity(layer); revisionOfLayer = getLayerContentRevision(layer)
            post({ type: 'ack' }); break
          case 'patch-batch': case 'patch': {
            for (const patch of data.type === 'patch' ? [data] : data.patches) {
              const { points, rect } = patch
              if (!points.count || points.count > 4096 || points.count !== points.indices.length || points.count !== points.before.length || points.count !== points.after.length ||
                rect.width > 64 || rect.height > 64) throw Error('Invalid general raster patch')
              const begin = performance.now()
              if (profile) {
                firstPatchAt ??= begin; patchCount++
                const input = inputAt.shift()
                if (input !== undefined) inputLagMs.push(begin - input)
              }
              for (let y = Math.floor(rect.y / 64); y <= Math.floor((rect.y + rect.height - 1) / 64); y++) {
                for (let x = Math.floor(rect.x / 64); x <= Math.floor((rect.x + rect.width - 1) / 64); x++) {
                  dirtyTiles.set(x + ',' + y, { x: x * 64, y: y * 64, width: Math.min(64, width - x * 64), height: Math.min(64, height - y * 64) })
                }
              }
              publishRasterStrokePatch(doc, layer, edit, points, rect)
              storage = rasterStorageIdentity(layer); revisionOfLayer = getLayerContentRevision(layer)
              alias = shareRasterSurface(layer)
              invalidate(rect); rememberPaintedDrag(drag, session.tool)
              const published = performance.now() - begin
              publishMs += published
              if (profile) maxPublicationMs = Math.max(maxPublicationMs, published)
            }
            post({ type: 'ack' }); break
          }
          case 'slice': break
          case 'ready':
            // Learn the real cost of the batch that just finished. An exponentially
            // weighted estimate follows brush size and ink changes mid-stroke.
            // The round trip itself cannot be the measurement: it also contains
            // compositing, so on a large canvas it would shrink every batch to one
            // sample and cost a frame per sample. Publishing is what a batch really
            // costs the main thread.
            if (moveSamples && publishMs > 0) {
              const perSample = publishMs / moveSamples
              msPerSample = msPerSample ? msPerSample * 0.7 + perSample * 0.3 : perSample
            }
            moveSamples = 0
            ready = true; pump?.(); break
        }
      } catch (error) { reject(error) }
    }
    let retained = false, outcome: 'ok' | 'error' | 'canceled' = 'error'
    try {
      const brush = start.settings.brushImage
      if (brush && brush.coverage.byteLength + (brush.colors?.byteLength ?? 0) + (brush.paintColors?.byteLength ?? 0) > 262144) {
        const image = await transferableStrokeImage(brush, signal, current)
        post({ type: 'prepare', start: { ...start, settings: { ...start.settings, brushImage: image.brush } }, reuse }, image.transfers)
      } else post({ type: 'prepare', start, reuse })
      const send = (piece: Parameters<Parameters<typeof sendGeneralRasterSnapshot>[2]>[0]) => post(piece, [piece.words.buffer as ArrayBuffer])
      if (!reuse) await sendGeneralRasterSnapshot(layer, selection?.mask, send, signal, current)
      else if (selection?.mask) await sendGeneralRasterSelection(selection.mask, send, signal, current)
      if (!active || signal.aborted || !current()) throw abortError()
      post({ type: 'start' })
      await done
      if (!commit || !active || !current()) throw abortError()
      unsubscribe(); commit(); outcome = 'ok'
      // A finished worker holds only its versioned layer mirror while idle.
      if (storage === rasterStorageIdentity(layer) && revisionOfLayer === getLayerContentRevision(layer)) {
        worker.onmessage = worker.onerror = worker.onmessageerror = null
        releaseIdle()
        const timer = setTimeout(() => { if (idle?.entry.worker === worker) releaseIdle() }, 30000)
        idle = { layer, entry: { worker, storage, revision: revisionOfLayer, width: layer.width, height: layer.height, timer },
          unsubscribe: useWorkspace.subscribe(state => { if (!state.sessions.some(s => s.document === doc)) releaseIdle() }) }
        retained = true
      }
    } catch (error) {
      rollback?.()
      if (!(error instanceof DOMException && error.name === 'AbortError')) throw error
      outcome = 'canceled'
    } finally {
      if (profile && runtimeDiagnosticsActive()) recordRuntimeDiagnostic('operation-end', 'canvas.raster-stroke.worker.general', {
        documentId: id, layerId: layer.id, size: session.brushSize, inkMode: session.inkMode, timing: 'async-wall',
        outcome, sampleCount: samples, patchCount,
        firstPatchMs: firstPatchAt === undefined ? null : firstPatchAt - started, maxPublicationMs,
        releaseToDoneMs: releaseAt === undefined ? null : performance.now() - releaseAt, durationMs: performance.now() - started,
        heldMs: heldMs === undefined ? null : Math.round(heldMs), ...summarizeInputLag(inputLagMs) })
      active = false; cancelAnimationFrame(frameHandle); unsubscribe(); signal.removeEventListener('abort', abort); pump = abort = rollback = undefined; moves.length = 0
      if (!retained) worker.terminate()
    }
  }, error => { active = false; unsubscribe(); moves.length = 0; useWorkspace.getState().setMessage(error instanceof Error ? error.message : String(error)) })
}
