import type { CanvasDragState as DragState, CanvasPoint as Point, PointerClientPoint } from '@/core/canvas-input'
import { activeBrushInputsForTool } from '@/core/brushes'
import { measureRuntimeDiagnostic, runtimeDiagnosticsActive } from '@/core/runtime-diagnostics'
import type { DocumentSession } from '@/store/workspace'
import type { SelectionRect } from '@shared/types-selection'
import type { StrokePreferences } from './canvas-stroke-brush'

export interface StrokeMove {
  session: DocumentSession
  drag: DragState
  previousPoint: Point
  pointerType: string
  pointerSamples: readonly PointerClientPoint[]
  preferences: StrokePreferences
}
export interface StrokeGeometry {
  documentPointsAt(x: number, y: number, continuous?: boolean, allowOutsideCopies?: boolean): {local: Point; repeated: Point; offset: Point} | null
}
export interface StrokeInvalidation {
  strokeSegment(from: Point, to: Point, size: number, angle: number): void
  rect(rect: SelectionRect): void
  all(): void
  requestDraw(): void
}

type StrokeStage = 'prepare' | 'samples' | 'paint' | 'invalidation' | 'schedule'

class StrokeTiming {
  durations: Record<StrokeStage, number> = { prepare: 0, samples: 0, paint: 0, invalidation: 0, schedule: 0 }
  paintLines = 0
  paintStamps = 0
  fullInvalidations = 0
  segmentInvalidations = 0
  dirtyRects = 0
  dirtyRectPixels = 0
  private stage: StrokeStage = 'prepare'
  private start = performance.now()

  enter(next: StrokeStage): StrokeStage {
    const previous = this.stage
    const now = performance.now()
    this.durations[this.stage] += now - this.start
    this.stage = next
    this.start = now
    return previous
  }
}

type StrokeProcessor = (input: StrokeMove, geometry: StrokeGeometry, invalidation: StrokeInvalidation, timing?: StrokeTiming) => void

export function diagnoseRasterStroke(process: StrokeProcessor) {
  return (input: StrokeMove, geometry: StrokeGeometry, invalidation: StrokeInvalidation): void => {
    if (!runtimeDiagnosticsActive()) return process(input, geometry, invalidation)
    const { session, drag } = input
    let timing: StrokeTiming
    measureRuntimeDiagnostic('canvas.raster-stroke.move', () => {
      timing = new StrokeTiming()
      try {
        process(input, geometry, {
          all() {
            timing.fullInvalidations++
            invalidation.all()
          },
          strokeSegment(from, to, size, angle) {
            timing.segmentInvalidations++
            invalidation.strokeSegment(from, to, size, angle)
          },
          rect(rect) {
            // Isometric tail repaint interleaves damage submission with painting.
            const previous = drag.isoAlignedStroke ? timing.enter('invalidation') : undefined
            timing.dirtyRects++
            timing.dirtyRectPixels += rect.width * rect.height
            invalidation.rect(rect)
            if (previous) timing.enter(previous)
          },
          requestDraw() {
            timing.enter('schedule')
            invalidation.requestDraw()
          }
        }, timing)
      } finally { timing.enter('schedule') }
    }, () => {
      const brush = activeBrushInputsForTool(session.tool, session.fillKind ?? 'bucket', session.brushImage, session.brushTexture)
      return {
        documentId: session.document.id, layerId: drag.edit?.layerId ?? null,
        tool: session.tool, inkMode: session.tool === 'eraser' ? 'simple' : session.inkMode,
        brushShape: session.brushShape, brushSize: session.brushSize, brushTexture: brush.texture,
        imageBrush: Boolean(brush.imageBrush), pointerSamples: input.pointerSamples.length,
        strokePath: drag.isoAlignedStroke ? (drag.isoGridPointer ? 'iso-grid' : 'iso-aligned') : session.perfectPixels ? 'perfect-pixel' : 'raster',
        paintLines: timing.paintLines, paintStamps: timing.paintStamps,
        fullInvalidations: timing.fullInvalidations, segmentInvalidations: timing.segmentInvalidations,
        dirtyRects: timing.dirtyRects, dirtyRectPixels: timing.dirtyRectPixels,
        stages: Object.entries(timing.durations).map(([stage, ms]) => `${stage}:${ms.toFixed(1)}ms`).join(','),
        stageTiming: 'exclusive-wall-time'
      }
    }, detail => String(detail.inkMode))
  }
}
