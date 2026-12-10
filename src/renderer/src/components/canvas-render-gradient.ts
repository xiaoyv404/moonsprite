import { pendingGradientFor } from '@/core/canvas-gradient-confirmation'
import type { RgbaColor } from '@shared/types-color'
import { deviceAlignedCanvasRect } from '@/core/canvas-render-plan'
import { type CanvasDragState as DragState } from '@/core/canvas-input'
import { type RasterContext2D } from '@/components/canvas-selection-renderer'
import type * as React from 'react'
import type { DocumentSession } from '@/store/workspace-types'
import { resolveRadialGradientGeometry } from '@/core/gradient'
import { backgroundGradientFor } from './canvas-gradient-background'
import { rasterGradientPreview, type GradientPreviewFrame } from './canvas-gradient-preview-raster'
import type { GradientCompositePreviewCache, GradientPreviewSurface, GradientPreviewCoverageCache } from './canvas-stage-helpers'
export function renderCanvasGradient({
  canRenderToolPreview,
  drag,
  session,
  gradientStops,
  paintSelectionForDrag,
  repeatCopies,
  gradientPreviewDiagnosticsRef,
  document,
  activeLayer,
  isolatedLayerMask,
  gradientCompositePreviewCacheRef,
  currentSession,
  gradientDither,
  gradientType,
  gradientGeometryOptionsForDrag,
  previewOriginX, previewOriginY,
  deviceScale,
  view,
  gradientPreviewSurfaceRef,
  checkerboard,
  originX,
  originY,
  gradientPreviewCoverageCacheRef,
  context,
  clipCanvasCopy,
  smoothPixelSampling,
  gradientPreviewInputAtRef,
  gradientLineVisible,
  gradientLineColor, guideContext = context
}: {
  canRenderToolPreview: boolean
  drag: DragState | null
  session: DocumentSession
  gradientStops: import('@shared/types-brush').GradientStop[] | undefined
  paintSelectionForDrag: (drag: import('@/core/canvas-input').CanvasDragState) => import('@shared/types-selection').SelectionMask | null
  repeatCopies: {
    x: number
    y: number
    originX: number
    originY: number
    fromX: number
    fromY: number
    toX: number
    toY: number
  }[]
  gradientPreviewDiagnosticsRef: React.RefObject<{
    record(
      key: string,
      detail: import('@/core/runtime-diagnostics').RuntimeDiagnosticDetail,
      timing: import('@/core/gradient-preview-diagnostics').GradientPreviewTiming
    ): void
    flush: () => void
  } | null>
  document: import('@shared/types-document').SpriteDocument
  activeLayer: import('@shared/types-layer').RasterLayer
  isolatedLayerMask: import('@shared/types-layer').LayerMask | null
  gradientCompositePreviewCacheRef: React.RefObject<GradientCompositePreviewCache | null>
  currentSession: DocumentSession
  gradientDither: import('@shared/types-brush').GradientDither
  gradientType: import('@shared/types-brush').GradientType
  gradientGeometryOptionsForDrag: (
    drag: Pick<import('@/core/canvas-input').CanvasDragState, 'constrain' | 'gradientAngle' | 'gradientFromCenter' | 'gradientRadialGeometry'>
  ) => import('@/core/gradient-color').GradientGeometryOptions | undefined
  previewOriginX: number
  previewOriginY: number
  deviceScale: import('@/core/canvas-render-plan').CanvasDeviceScale
  view: import('@shared/types-view').ViewState
  gradientPreviewSurfaceRef: React.RefObject<GradientPreviewSurface | null>
  checkerboard: import('@/core/file-preferences').CheckerboardPreferences
  originX: number
  originY: number
  gradientPreviewCoverageCacheRef: React.RefObject<GradientPreviewCoverageCache | null>
  context: RasterContext2D
  clipCanvasCopy: (
    targetContext: RasterContext2D,
    copy: {
      x: number
      y: number
    }
  ) => void
  smoothPixelSampling: boolean
  gradientPreviewInputAtRef: React.RefObject<number>
  gradientLineVisible: boolean
  gradientLineColor: RgbaColor
  guideContext?: RasterContext2D
}) {
  if (canRenderToolPreview && drag?.kind === 'gradient') {
    const moved = drag.start.x !== drag.last.x || drag.start.y !== drag.last.y
    if (moved && drag.gradientPaintRegion !== null) {
      const startColor = drag.color ?? session.primaryColor
      const endColor = drag.gradientEndColor ?? session.secondaryColor
      const activeGradientStops = drag.gradientStops ?? gradientStops
      const selection = paintSelectionForDrag(drag)
      const paintRegion = drag.gradientPaintRegion
      let previewFromX = Math.min(...repeatCopies.map((copy) => copy.fromX))
      let previewFromY = Math.min(...repeatCopies.map((copy) => copy.fromY))
      let previewToX = Math.max(...repeatCopies.map((copy) => copy.toX))
      let previewToY = Math.max(...repeatCopies.map((copy) => copy.toY))
      if (selection) {
        previewFromX = Math.max(previewFromX, selection.x)
        previewFromY = Math.max(previewFromY, selection.y)
        previewToX = Math.min(previewToX, selection.x + selection.width)
        previewToY = Math.min(previewToY, selection.y + selection.height)
      }
      if (paintRegion) {
        previewFromX = Math.max(previewFromX, paintRegion.x)
        previewFromY = Math.max(previewFromY, paintRegion.y)
        previewToX = Math.min(previewToX, paintRegion.x + paintRegion.width)
        previewToY = Math.min(previewToY, paintRegion.y + paintRegion.height)
      }
      if (previewToX > previewFromX && previewToY > previewFromY) {
        const frame: GradientPreviewFrame = { start: drag.start, last: drag.last, startColor, endColor, activeGradientStops,
          gradientDither, gradientType, geometry: gradientGeometryOptionsForDrag(drag), previewFromX, previewFromY, previewToX, previewToY,
          deviceScale, view: { zoom: view.zoom, relativeLuminance: view.relativeLuminance }, checkerboard, originX, originY,
          previewOriginX, previewOriginY, revision: currentSession.revision, isolatedLayerMask: Boolean(isolatedLayerMask) }
        const started = performance.now()
        const background = backgroundGradientFor(drag)
        const result = background ? background.preview(frame, selection) : rasterGradientPreview(document, activeLayer, selection, paintRegion, frame,
          { gradientCompositePreviewCacheRef, gradientPreviewCoverageCacheRef, gradientPreviewSurfaceRef })
        if (result) {
          const { targetX, targetY, targetWidth, targetHeight, path, composite } = result
          for (const copy of repeatCopies) {
            context.save()
            clipCanvasCopy(context, copy)
            context.globalCompositeOperation = 'source-over'
            context.globalAlpha = 1
            context.imageSmoothingEnabled = smoothPixelSampling
            if (smoothPixelSampling) context.imageSmoothingQuality = 'high'
            const gradientBoundary = deviceAlignedCanvasRect(
              targetX + copy.originX - originX,
              targetY + copy.originY - originY,
              targetWidth,
              targetHeight,
              deviceScale
            )
            context.drawImage(
              result.image,
              0,
              0,
              result.image.width,
              result.image.height,
              gradientBoundary.left,
              gradientBoundary.top,
              gradientBoundary.width,
              gradientBoundary.height
            )
            context.restore()
          }
          const gradientDiagnostic = gradientPreviewDiagnosticsRef.current
          if (gradientDiagnostic && gradientPreviewInputAtRef.current > 0) {
            const endedAt = performance.now()
            gradientDiagnostic.record(
              `${path}:${composite}:${gradientDither}:${document.width}:${document.height}:${view.zoom}`,
              {
                path,
                composite,
                dither: gradientDither,
                type: gradientType,
                zoom: view.zoom,
                width: document.width,
                height: document.height,
                stops: activeGradientStops?.length ?? 2,
                selectionMask: Boolean(selection?.mask),
                paintMask: Boolean(paintRegion?.mask),
                sourcePixels: result.sourcePixels,
                visiblePixels: result.visiblePixels,
                layers: document.layers.length,
                backgroundLayer: Boolean(activeLayer.background),
                worker: Boolean(background)
              },
              {
                prepare: result.prepare,
                raster: result.raster,
                upload: result.upload,
                total: background ? result.prepare + result.raster + result.upload + endedAt - started : endedAt - started,
                inputLag: gradientPreviewInputAtRef.current ? endedAt - gradientPreviewInputAtRef.current : 0
              }
            )
            gradientPreviewInputAtRef.current = 0
          }
        }
      }
    }
    for (const copy of repeatCopies) {
      const context = guideContext
      context.save()
      clipCanvasCopy(context, copy)
      if (gradientLineVisible || pendingGradientFor(document.id)) {
        context.strokeStyle = `rgb(${gradientLineColor.r} ${gradientLineColor.g} ${gradientLineColor.b} / ${gradientLineColor.a / 255})`
        context.fillStyle = context.strokeStyle
        context.lineWidth = 1
        context.setLineDash([])
        const startX = copy.originX + (drag.start.x + 0.5) * view.zoom
        const startY = copy.originY + (drag.start.y + 0.5) * view.zoom
        const endX = copy.originX + (drag.last.x + 0.5) * view.zoom
        const endY = copy.originY + (drag.last.y + 0.5) * view.zoom
        context.beginPath()
        if (gradientType === 'radial') {
          const geometry = resolveRadialGradientGeometry(drag.start, drag.last, gradientGeometryOptionsForDrag(drag))
          const centerX = copy.originX + (geometry.center.x + 0.5) * view.zoom
          const centerY = copy.originY + (geometry.center.y + 0.5) * view.zoom
          context.save()
          context.translate(centerX, centerY)
          context.rotate(((geometry.angle ?? 0) * Math.PI) / 180)
          context.ellipse(0, 0, Math.max(0.5, geometry.radiusX * view.zoom), Math.max(0.5, geometry.radiusY * view.zoom), 0, 0, Math.PI * 2)
          context.restore()
        } else {
          context.moveTo(startX, startY)
          context.lineTo(endX, endY)
        }
        context.stroke()
        if (gradientType === 'radial') {
          const geometry = resolveRadialGradientGeometry(drag.start, drag.last, gradientGeometryOptionsForDrag(drag))
          const centerX = copy.originX + (geometry.center.x + 0.5) * view.zoom
          const centerY = copy.originY + (geometry.center.y + 0.5) * view.zoom
          context.fillRect(centerX - 2, centerY - 2, 5, 5)
          if (pendingGradientFor(document.id)) context.fillRect(endX - 2, endY - 2, 5, 5)
        } else {
          context.fillRect(startX - 2, startY - 2, 5, 5)
          context.fillRect(endX - 2, endY - 2, 5, 5)
        }
      }
      context.restore()
    }
  }
}
