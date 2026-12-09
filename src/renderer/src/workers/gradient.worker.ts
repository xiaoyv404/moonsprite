import type { SpriteDocument } from '@shared/types-document'
import type { RasterLayer } from '@shared/types-layer'
import type { SelectionMask } from '@shared/types-selection'
import type { GradientReply, GradientRequest } from '../components/canvas-gradient-background'
import { rasterGradientPreview, type GradientRasterCaches } from '../components/canvas-gradient-preview-raster'
import { computeGradientRegion } from '../core/gradient-region'
import { findLayerMask } from '../core/document-model'
import { rehydrateRuntimeRasterDocument } from '../core/runtime-raster'

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<GradientRequest>) => void
  postMessage(message: GradientReply, transfer?: Transferable[]): void
}
let document: SpriteDocument
let layer: RasterLayer
let region: SelectionMask | null
let selection: SelectionMask | null = null
const caches: GradientRasterCaches = { gradientCompositePreviewCacheRef: { current: null }, gradientPreviewCoverageCacheRef: { current: null },
  gradientPreviewSurfaceRef: { current: null } }
scope.onmessage = ({ data }) => {
  try {
    if (data.type !== 'preview') {
      document = data.document
      rehydrateRuntimeRasterDocument(document)
      const target = document.layers.find(item => item.id === data.layerId) ?? findLayerMask(document, data.layerId)
      if (!target) throw new Error('Missing gradient target')
      layer = target
      if (data.type === 'stack') {
        caches.gradientCompositePreviewCacheRef.current = null
        return
      }
      const start = performance.now()
      region = computeGradientRegion(document, layer, data.seed, data.options)
      scope.postMessage({ type: 'region', region, duration: performance.now() - start })
      return
    }
    if (data.selection !== undefined) selection = data.selection
    const result = rasterGradientPreview(document, layer, selection, region, data.frame, caches)
    const image = result?.image.transferToImageBitmap()
    scope.postMessage({ type: 'preview', id: data.id, result: result && image ? { ...result, image } : null }, image ? [image] : [])
  } catch { scope.postMessage({ type: 'failed' }) }
}
