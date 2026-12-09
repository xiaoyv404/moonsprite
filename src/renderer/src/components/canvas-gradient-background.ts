import type { SpriteDocument } from '@shared/types-document'
import type { RasterLayer } from '@shared/types-layer'
import type { SelectionMask } from '@shared/types-selection'
import type { CanvasDragState, CanvasPoint } from '@/core/canvas-input-contracts'
import { gradientWorkerSnapshot } from '@/core/gradient-worker-snapshot'
import { computeGradientRegion, type GradientRegionOptions } from '@/core/gradient-region'
import type { GradientPreviewFrame, GradientPreviewResult } from './canvas-gradient-preview-raster'

export type GradientRequest =
  | { type: 'start'; document: SpriteDocument; layerId: string; seed: CanvasPoint; options: GradientRegionOptions }
  | { type: 'stack'; document: SpriteDocument; layerId: string }
  | { type: 'preview'; id: number; frame: GradientPreviewFrame; selection?: SelectionMask | null }
export type GradientReply =
  | { type: 'region'; region: SelectionMask | null; duration: number }
  | { type: 'preview'; id: number; result: (Omit<GradientPreviewResult, 'image'> & { image: ImageBitmap }) | null }
  | { type: 'failed' }

const gestures = new WeakMap<CanvasDragState, GradientBackground>()
export const backgroundGradientFor = (drag: CanvasDragState) => gestures.get(drag)

// Keep the press target valid through cooperative copy, delayed replies, and release.
// A cancelled gesture keeps an empty region even if its old Worker replies later.
const invalidated = new WeakSet<CanvasDragState>()
export const gradientInvalidated = (drag: CanvasDragState) => invalidated.has(drag)

class GradientBackground {
  private worker: Worker
  private ready = false
  private singleLayer: boolean
  private simpleTop: boolean
  private sequence = 0
  private busy = false
  private viewportKey = ''
  private key = ''
  private selection: SelectionMask | null | undefined
  private sentSelection: SelectionMask | null | undefined
  private latest?: Extract<GradientRequest, { type: 'preview' }>
  private result: Extract<GradientReply, { type: 'preview' }>['result'] = null
  private timer: ReturnType<typeof setTimeout>

  constructor(private drag: CanvasDragState, private document: SpriteDocument, private layer: RasterLayer, seed: CanvasPoint, options: GradientRegionOptions,
    private fallback: () => SelectionMask | null, private draw: () => void, private validTarget: () => boolean) {
    this.singleLayer = options.fillReference === 'current-layer'
    this.simpleTop = document.layers.at(-1) === layer && document.colorMode === 'rgba' && layer.format === 'rgba'
      && layer.visible && layer.opacity === 1 && layer.blendMode === 'normal' && !layer.clippingMask && !layer.background && !layer.layerStyles
      && !layer.groupId && !document.animation?.layerMasks?.some(entry => entry.layerId === layer.id && entry.frameId === document.animation?.activeFrameId)
    this.worker = new Worker(new URL('../workers/gradient.worker.ts', import.meta.url), { type: 'module', name: 'moonsprite-gradient' })
    this.worker.onmessage = ({ data }: MessageEvent<GradientReply>) => {
      if (gestures.get(drag) !== this) { if (data.type === 'preview') data.result?.image.close(); return }
      if (!this.checkTarget()) { if (data.type === 'preview') data.result?.image.close(); return }
      if (data.type === 'failed') { this.fail(); return }
      if (data.type === 'region') {
        drag.gradientPaintRegion = data.region
        this.ready = true
        this.dispatch()
        window.__moonSpriteCanvasProbe?.recordOperationStage?.('gradient.worker-region', data.duration)
        draw()
        return
      }
      this.busy = false
      if (data.id === this.sequence) {
        this.result?.image.close()
        this.result = data.result
        if (data.result) window.__moonSpriteCanvasProbe?.recordOperationStage?.('gradient.worker-preview', data.result.raster, { id: data.id })
        draw()
      } else data.result?.image.close()
      this.dispatch()
    }
    this.worker.onerror = this.worker.onmessageerror = () => this.fail()
    // Post the source once per gesture, after pointerdown returns. Never transfer live buffers.
    this.timer = setTimeout(async () => {
      try {
        const valid = () => gestures.get(drag) === this && this.checkTarget()
        const source = this.singleLayer ? { ...document, layers: [layer], groups: [], animation: undefined } : document
        const started = performance.now()
        const snapshot = await gradientWorkerSnapshot(source, valid)
        if (!valid()) return
        window.__moonSpriteCanvasProbe?.recordOperationStage?.('gradient.worker-snapshot', performance.now() - started,
          { layers: source.layers.length, bytes: snapshot.transfers.reduce((total, buffer) => total + buffer.byteLength, 0) })
        this.worker.postMessage({ type: 'start', document: snapshot.document, layerId: layer.id, seed, options } satisfies GradientRequest, snapshot.transfers)
      } catch { this.fail() }
    }, 0)
  }

  checkTarget() {
    if (this.validTarget()) return true
    invalidated.add(this.drag)
    this.drag.gradientPaintRegion = null
    this.finish(false)
    this.draw()
    return false
  }

  private fail() {
    if (gestures.get(this.drag) !== this || !this.checkTarget()) return
    this.finish(true)
    this.draw()
  }

  finish(requireRegion: boolean) {
    if (gestures.get(this.drag) !== this) return
    clearTimeout(this.timer)
    gestures.delete(this.drag)
    this.worker.terminate()
    this.result?.image.close()
    if (requireRegion && !this.ready) this.drag.gradientPaintRegion = this.fallback()
  }

  preview(frame: GradientPreviewFrame, selection: SelectionMask | null): GradientPreviewResult | null {
    if (!this.checkTarget()) return null
    const key = JSON.stringify(frame)
    if (key !== this.key || selection !== this.selection) {
      const viewportKey = JSON.stringify([frame.previewFromX, frame.previewFromY, frame.previewToX, frame.previewToY,
        frame.previewOriginX, frame.previewOriginY, frame.originX, frame.originY, frame.deviceScale, frame.view, frame.checkerboard, frame.isolatedLayerMask, frame.revision])
      if (viewportKey !== this.viewportKey || selection !== this.selection) {
        this.result?.image.close()
        this.result = null
      }
      this.key = key
      this.viewportKey = viewportKey
      this.selection = selection
      this.latest = { type: 'preview', id: ++this.sequence, frame }
      this.dispatch()
    }
    return this.result
  }

  private async loadStack() {
    this.busy = true
    try {
      const valid = () => gestures.get(this.drag) === this && this.checkTarget()
      const snapshot = await gradientWorkerSnapshot(this.document, valid)
      if (!valid()) return
      this.worker.postMessage({ type: 'stack', document: snapshot.document, layerId: this.layer.id } satisfies GradientRequest, snapshot.transfers)
      this.singleLayer = false
      this.busy = false
      this.dispatch()
    } catch { this.fail() }
  }

  private dispatch() {
    if (!this.ready || this.busy || !this.latest) return
    const request = this.latest
    const { frame } = request
    // The single-layer seed also suffices to display opaque replacement on a
    // normal top layer. Recheck every frame: editable stops can reveal the backdrop.
    const opaque = frame.startColor.a === 255 && frame.endColor.a === 255 && (frame.activeGradientStops?.every(stop => stop.color.a === 255) ?? true)
    if (this.singleLayer && !(this.simpleTop && opaque) && !frame.isolatedLayerMask) {
      void this.loadStack()
      return
    }
    this.latest = undefined
    this.busy = true
    if (this.selection !== this.sentSelection) request.selection = this.selection
    this.sentSelection = this.selection
    try { this.worker.postMessage(request) } catch { this.fail() }
  }
}

export function startGradientBackground(drag: CanvasDragState, document: SpriteDocument, layer: RasterLayer, seed: CanvasPoint,
  settings: GradientRegionOptions, draw: () => void, validTarget: () => boolean = () => true) {
  backgroundGradientFor(drag)?.finish(false)
  const { gradientTolerance, gradientContiguous, fillReference, fillConnectivity } = settings
  const options = { gradientTolerance, gradientContiguous, fillReference, fillConnectivity }
  const fallback = () => computeGradientRegion(document, layer, seed, options)
  if (typeof Worker !== 'undefined' && document.width * document.height >= 512 * 512) {
    try {
      gestures.set(drag, new GradientBackground(drag, document, layer, seed, options, fallback, draw, validTarget))
      drag.gradientPaintRegion = null
      return
    } catch { /* Worker creation may be unavailable in embedded webviews. */ }
  }
  drag.gradientPaintRegion = fallback()
}
