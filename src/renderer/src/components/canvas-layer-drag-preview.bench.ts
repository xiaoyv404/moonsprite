import { afterAll, bench, describe, vi } from 'vitest'
import { createDocument, createLayer } from '@/core/document-model'
import { sessionFromDocument } from '@/store/workspace-session'
import { CanvasCompositeCache } from './canvas-composite-cache'
import { buildCanvasClickFlashRaster } from './canvas-click-flash'

// Count the real upload request but exclude native Canvas transfer and presentation.
let uploadBytes = 0
class ProbeCanvas {
  constructor(readonly width: number, readonly height: number) {}
  getContext() { return { save() {}, restore() {}, drawImage() {}, putImageData: ({ data }: ImageData) => { uploadBytes += data.byteLength } } }
}
vi.stubGlobal('OffscreenCanvas', ProbeCanvas)
vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} })
afterAll(() => vi.unstubAllGlobals())

describe('warm move-layer preview, alternately translate one document pixel', () => {
  for (const size of [512, 1024, 6400]) for (const upper of (size === 6400 ? [false] : [false, true])) {
    const doc = createDocument('move', size, size, 'rgba'), moving = doc.layers[0]
    moving.pixels.fill(255)
    if (upper) {
      const layer = createLayer('stationary upper', size, size, 'rgba')
      layer.pixels.fill(128)
      doc.layers.push(layer)
    }
    const zoom = size === 6400 ? 0.125 : 1
    const view = { ...sessionFromDocument(doc).view, zoom }, cache = new CanvasCompositeCache()
    const context = { save() {}, beginPath() {}, rect() {}, clip() {}, restore() {}, drawImage() {} } as unknown as CanvasRenderingContext2D
    const draw = () => {
      const rect = { x: moving.offsetX, y: 0, width: size, height: size }
      moving.offsetX = 1 - moving.offsetX
      cache.invalidateDocumentPlacementRect(rect, doc, undefined, [moving.id])
      cache.invalidateDocumentPlacementRect({ ...rect, x: moving.offsetX }, doc, undefined, [moving.id])
      cache.draw({ document: doc, context, view, originX: 0, originY: 0, canvasWidth: size * zoom, canvasHeight: size * zoom, imageSmoothingEnabled: zoom < 1,
        fromX: 0, fromY: 0, toX: size, toY: size, revision: 1, contentRevision: 1, movingLayerIds: [moving.id] })
    }
    draw(); uploadBytes = 0; draw()
    if (uploadBytes !== (size === 6400 ? size : size * size) * 4) throw new Error(`Unexpected warm upload: ${uploadBytes}`)
    bench(`${size}px ${upper ? 'with translucent upper' : 'single opaque'} (${uploadBytes / 1048576} MiB upload)`, draw, { time: 500, iterations: 10 })
    if (!upper && size !== 6400) bench(`${size}px click flash raster only`, () => {
      moving.offsetX = 1 - moving.offsetX
      buildCanvasClickFlashRaster({ contentKey: 'flash', layer: moving, palette: doc.palette, region: { x: moving.offsetX, y: 0, width: size - 1, height: size },
        originX: 0, originY: 0, zoom: 1, deviceScale: { x: 1, y: 1 } })
    }, { time: 500, iterations: 10 })
  }
})
