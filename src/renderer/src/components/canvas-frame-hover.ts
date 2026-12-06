import type { CanvasInputState } from '@/core/canvas-input'
import type { BrushPreviewMode } from '@/core/file-preferences'
import type { DocumentSession } from '@/store/workspace-types'
import type { CanvasOverlayDamage } from './canvas-overlay-damage'
import { createCanvasPreviewPixels } from './canvas-render-preview-pixels'
import { renderCanvasToolCursor } from './canvas-render-tool-cursor'
import { renderCanvasBrush } from './canvas-render-brush'
import { renderCanvasAirbrush } from './canvas-render-airbrush'
import { renderSelectionCursorPreview } from './canvas-render-selection-preview'
import type { createCanvasSelectionPaths } from './canvas-render-selection-paths'

export function frameHoverTool(s: DocumentSession, mode: BrushPreviewMode): boolean {
  return s.tool === 'shape' || s.tool === 'airbrush' || (s.tool === 'selection' && s.selectionKind === 'rectangle') || (s.tool === 'fill' && s.fillKind === 'bucket') ||
    (s.tool === 'line' && mode === 'full' && s.brushSize <= 64)
}

/** Prepared by a full frame: reuse its display document, compositor, clip and tool settings. */
export function createFrameHoverPreview(pixelPorts: Parameters<typeof createCanvasPreviewPixels>[0],
  cursor: Parameters<typeof renderCanvasToolCursor>[0], brush: Parameters<typeof renderCanvasBrush>[0],
  airbrush: Parameters<typeof renderCanvasAirbrush>[0], selection: Parameters<typeof renderSelectionCursorPreview>[0] &
    Pick<ReturnType<typeof createCanvasSelectionPaths>, 'drawSelectionCursorCorners'>, backdrop: HTMLCanvasElement) {
  const { currentSession: session, deviceScale } = pixelPorts
  const { tool, revision, contentRevision } = session
  let target: CanvasRenderingContext2D | undefined, prepared: ReturnType<typeof createCanvasPreviewPixels>
  return {
    supports(current: DocumentSession, input: CanvasInputState, view: DocumentSession['view'], mode: BrushPreviewMode) {
      return current.document === session.document && current.tool === tool && current.revision === revision && current.contentRevision === contentRevision &&
        view === pixelPorts.view && frameHoverTool(current, mode) && !current.animationPlaying && !current.freeTransformActive &&
        !input.drag && !input.sampling && !input.spaceHeld && !input.modifierBrushSize && input.pointer.visible
    },
    draw(context: CanvasRenderingContext2D, damage: CanvasOverlayDamage) {
      const include = (rect: ReturnType<typeof brush.previewPixelRect>) => damage.include(rect, deviceScale, 1)
      if (tool === 'selection') return renderSelectionCursorPreview({ ...selection, drawSelectionCursorCorners(x, y, color) {
        selection.drawSelectionCursorCorners(x, y, color, context, include)
      } })
      if (target !== context) { prepared = createCanvasPreviewPixels({ ...pixelPorts, context }); target = context }
      const drawPreviewPixel: typeof prepared.drawPreviewPixel = (x, y, color) => {
        const rects = prepared.drawPreviewPixel(x, y, color)
        for (const rect of rects) include(rect)
        return rects
      }
      if (tool === 'airbrush') return renderCanvasAirbrush({ ...airbrush, context, drawPreviewPixel, backdrop, includeOutline: include })
      renderCanvasToolCursor({ ...cursor, drawPreviewPixel })
      if (tool === 'line') renderCanvasBrush({ ...brush, context, brushPreviewOverlaySupported: () => false,
        fillPreviewPixelRects(entries) {
          for (const entry of entries) damage.include(entry.pixelRect, deviceScale, 1)
          prepared.fillPreviewPixelRects(entries)
        } })
    }
  }
}
export type FrameHoverPreview = ReturnType<typeof createFrameHoverPreview>
