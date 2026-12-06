import { bench, describe } from 'vitest'
import { createDocument } from '@/core/document-model'
import { sessionFromDocument } from '@/store/workspace-session'
import { bezierCurvePixelPoints, lineShapePixelPoints } from '@/core/tools-shapes'
import { createCanvasPreviewPixels } from './canvas-render-preview-pixels'
import { createCanvasBrushPath } from './canvas-render-brush-path'

// Measure pointer-drag preview preparation through the production compositor up to
// the Canvas batch boundary. Entries are rectangles, not native draws or frames.
describe('straight / curved drag preview on single RGBA layer', () => {
  for (const curve of [false, true]) for (const [size, zoom, texture] of [
    [1, 1, 'solid'], [64, 1, 'solid'], [64, 0.5, 'solid'], [64, 1, 'grain']
  ] as const) {
    const document = createDocument('probe', 256, 256, 'rgba'), layer = document.layers[0]
    const session = sessionFromDocument(document)
    Object.assign(session, { tool: 'line', brushShape: 'round', brushSize: size, brushOpacity: 100 })
    const view = { ...session.view, zoom, tileRepeatMode: 'off' as const }, deviceScale = { x: 1, y: 1 }
    const repeatCopies = [{ x: 0, y: 0, originX: 0, originY: 0, fromX: 0, fromY: 0, toX: 256, toY: 256 }]
    const pixels = createCanvasPreviewPixels({ document, currentSession: session, currentActiveLayer: layer, view, deviceScale, repeatCopies,
      compositePointSamplerRef: { current: null }, compositeReplacementSamplerRef: { current: null } } as Parameters<typeof createCanvasPreviewPixels>[0])
    let entries = 0
    const path = createCanvasBrushPath({ ...pixels, document, session, currentSession: session, currentActiveLayer: layer, view, deviceScale, repeatCopies,
      activeBrushTexture: texture, activeBrushImage: null, activeBrushPreviewMode: 'paint', proceduralAntialiasStrength: 0,
      activeBrushDither: undefined, symmetryCenter: session.symmetryCenter, balancedStraightLines: false,
      drawTilemapEditPreviewTiles: () => false, queueTilesetTilePreview: () => {},
      optimizedRotationEnabled: true, brushPatternOrigin: p => p, fillPreviewPixelRects: batch => { entries = batch.length }
    })
    const from = { x: 40, y: 64 }, to = { x: 216, y: 176 }, color = { r: 22, g: 80, b: 112, a: 255 }
    const draw = () => path.drawBrushPathPreview(curve ? bezierCurvePixelPoints(from, [{ x: 128, y: 20 }], to) : lineShapePixelPoints(from, to), color)
    draw()
    if (!entries) throw new Error('missing drag preview')
    bench(`${curve ? 'curve' : 'line'} ${size}px ${texture} ${zoom}x (${entries} rectangles)`, draw, { time: 500, iterations: 10 })
  }
})
