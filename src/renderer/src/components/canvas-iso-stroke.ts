import type { SpriteDocument } from '@shared/types-document'
import type { SelectionRect } from '@shared/types-selection'
import type { CanvasDragState, CanvasStrokePoint } from '@/core/canvas-input-contracts'
import { unionSelectionRects } from '@/core/document-composite-plan'
import { beginPixelEdit, revertPixelEdit, type PixelEdit } from '@/core/history'
import { beginBrushTailEdit, brushEditParent } from '@/core/tools-pixel-edit-state'

/** Aligned freehand turns lock the preceding segment. Only its successor can
 * still change direction, retract, or interpolate new endpoint dynamics. */
export function repaintIsoStrokeTail(
  document: SpriteDocument, drag: CanvasDragState,
  paint: (from: CanvasStrokePoint, to: CanvasStrokePoint, edit: PixelEdit) => void,
  invalidate?: (rect: SelectionRect) => void
): void {
  const previous = drag.edit!, path = drag.path!
  if (previous.dirtyRect) invalidate?.(previous.dirtyRect)
  revertPixelEdit(document, previous)
  const prefix = brushEditParent(previous) ?? beginPixelEdit(previous.layerId)
  const tail = beginBrushTailEdit(prefix)
  // With vertex snapping an advance can move the penultimate anchor, too.
  const stableCount = Math.max(0, path.length - (drag.isoAlignedGridVertex ? 3 : 2))
  const previousBounds = prefix.dirtyRect
  prefix.dirtyRect = undefined
  for (let i = (drag.isoStableSegmentCount ?? 0) + 1; i <= stableCount; i++) paint(path[i - 1], path[i], prefix)
  if (prefix.dirtyRect) invalidate?.(prefix.dirtyRect)
  if (previousBounds) prefix.dirtyRect = prefix.dirtyRect ? unionSelectionRects(previousBounds, prefix.dirtyRect) : previousBounds
  for (let i = stableCount + 1; i < path.length; i++) paint(path[i - 1], path[i], tail)
  if (tail.dirtyRect) invalidate?.(tail.dirtyRect)
  drag.isoStableSegmentCount = stableCount
  drag.edit = tail
}
