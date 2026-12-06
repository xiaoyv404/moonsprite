import type { CanvasInputState } from '@/core/canvas-input'
import type { BrushPreviewMode } from '@/core/file-preferences'
import type { DocumentSession } from '@/store/workspace-types'
import type { CanvasOverlayDamage } from './canvas-overlay-damage'
import { createCanvasPreviewPixels } from './canvas-render-preview-pixels'
import { renderCanvasToolCursor } from './canvas-render-tool-cursor'
import { renderCanvasBrush } from './canvas-render-brush'

export function frameHoverTool(s: DocumentSession, mode: BrushPreviewMode): boolean {
  return s.tool === 'shape' || (s.tool === 'fill' && s.fillKind === 'bucket') ||
    (s.tool === 'line' && mode === 'full' && s.brushSize <= 64)
}

/** Prepared by a full frame: reuse its display document, compositor, clip and tool settings. */
export function createFrameHoverPreview(pixelPorts: Parameters<typeof createCanvasPreviewPixels>[0],
  cursor: Parameters<typeof renderCanvasToolCursor>[0], brush: Parameters<typeof renderCanvasBrush>[0]) {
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
      if (target !== context) { prepared = createCanvasPreviewPixels({ ...pixelPorts, context }); target = context }
      renderCanvasToolCursor({ ...cursor, drawPreviewPixel(x, y, color) {
        const rects = prepared.drawPreviewPixel(x, y, color)
        for (const rect of rects) damage.include(rect, deviceScale, 1)
        return rects
      } })
      if (tool === 'line') renderCanvasBrush({ ...brush, context, brushPreviewOverlaySupported: () => false,
        fillPreviewPixelRects(entries) {
          for (const entry of entries) damage.include(entry.pixelRect, deviceScale, 1)
          prepared.fillPreviewPixelRects(entries)
        } })
    }
  }
}
export type FrameHoverPreview = ReturnType<typeof createFrameHoverPreview>
