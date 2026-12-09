import { publishEditorEvent } from '@/core/extension-editor-events'
import type { RasterLayer } from '@shared/types-layer'
import type { RgbaColor } from '@shared/types-color'
import type { SelectionMask } from '@shared/types-selection'
import { createCompositePointSampler } from '@/core/document-composite'
import { floodFillSymmetric } from '@/core/tools-fill'
import { useWorkspace, type DocumentSession } from '@/store/workspace'
import { CanvasInputState } from '@/core/canvas-input-controller'
import { type CanvasDragState as DragState, type CanvasPoint as Point } from '@/core/canvas-input-contracts'
import { canComputeSolidFill, startCanvasSolidFill } from './canvas-async-solid-fill'
import { cancelPendingSolidFills, pendingSolidFillsDone } from '@/core/pending-solid-fill'
import type { PixelEdit } from '@/core/history'

export interface BucketInput {
  session: DocumentSession
  fillKind: import('@shared/types-brush').FillKind
  event: React.PointerEvent<HTMLCanvasElement>
  pixelEditSelection: SelectionMask | null
  activeColor: (button?: number) => RgbaColor
  editableLayer: RasterLayer
  activeBrushImage: import('@shared/types-brush').ImageBrush | null
  activeBrushTexture: import('@shared/types-brush').BrushTexture
  proceduralAntialiasStrength: number
  activeBrushPaintMode: import('@shared/types-brush').BrushPaintMode
  state: ReturnType<typeof useWorkspace.getState>
}

interface BucketPorts {
  inputRef: import('react').RefObject<CanvasInputState>
  symmetryCenter: import('@/core/symmetry').SymmetryCenter
  t: (key: import('@/locales/contracts').TranslationKey) => string
  draw: () => void
}

export function beginBucketFill(input: BucketInput, fillPoint: Point, { inputRef, symmetryCenter, t, draw }: BucketPorts): void {
  const { session, fillKind, event, pixelEditSelection, activeColor, editableLayer, activeBrushImage, activeBrushTexture, proceduralAntialiasStrength, activeBrushPaintMode, state } = input
  const operationProbe = window.__moonSpriteCanvasProbe
  const profiler = operationProbe?.recordOperationStage
    ? {
        record: (stage: string, duration: number, detail?: Record<string, number | string | boolean>) =>
          operationProbe.recordOperationStage?.(stage, duration, detail)
      }
    : undefined
  const started = profiler ? performance.now() : 0
  const color = { ...activeColor(event.button) }
  const syncFill = () => floodFillSymmetric(
    session.document,
    editableLayer,
    fillPoint.x,
    fillPoint.y,
    color,
    pixelEditSelection,
    session.fillMode === 'contiguous',
    activeBrushImage,
    session.brushSize,
    session.brushImageSettings,
    activeBrushTexture,
    session.brushTextureScale,
    proceduralAntialiasStrength,
    activeBrushPaintMode,
    session.symmetryAxes,
    symmetryCenter,
    session.fillTolerance,
    session.fillMode === 'contiguous' && session.fillGapClosing ? session.fillGapThreshold : 0,
    profiler,
    {
      sourceColorAt: session.fillReference === 'visible-layers' ? createCompositePointSampler(session.document) : undefined,
      connectivity: session.fillConnectivity,
      patternBrushes: activeBrushImage && session.fillPatternBrushes?.some(brush => brush.id === activeBrushImage.id) ? session.fillPatternBrushes : undefined
    },
    session.fillPatternMode,
    session.fillPatternSettings
  )
  const drag: DragState = { kind: 'fill', start: fillPoint, last: fillPoint, color, startedAt: Date.now() }
  const complete = (edit: PixelEdit | null) => {
    if (!edit) return
    const commitStartedAt = operationProbe?.recordOperationStage ? performance.now() : 0
    const historyLabel = activeBrushImage || activeBrushTexture !== 'solid'
        ? t('canvas.history.brushFill')
        : session.fillMode === 'contiguous'
          ? t('canvas.history.contiguousFill')
          : t('canvas.history.nonContiguousFill')
    const committed = state.commitPixelEdit(edit, historyLabel)
    if (committed) publishEditorEvent('fill.completed', session.document.id)
    drag.edit = edit
    drag.fillHistoryEntry = committed ?? undefined
    draw()
    profiler?.record('bucket.click-to-draw', performance.now() - started)
    operationProbe?.recordOperationStage?.('bucket.prepare-total', performance.now() - commitStartedAt, {
      points: edit.before.size + (edit.points?.count ?? 0),
      runs: edit.runs?.length ?? 0
    })
  }
  if (fillKind === 'bucket' && !pixelEditSelection && !activeBrushImage && activeBrushTexture === 'solid' && activeBrushPaintMode === 'paint'
    && canComputeSolidFill(session, editableLayer, color, fillPoint)) {
    inputRef.current.drag = drag
    drag.fillController = startCanvasSolidFill(session, editableLayer, color, fillPoint, inputRef.current, complete)
    const canvas = event.currentTarget
    if (canvas) {
      canvas.dataset.fillPending = 'true'
      void pendingSolidFillsDone(session.document.id)?.finally(() => { delete canvas.dataset.fillPending })
    }
  } else {
    cancelPendingSolidFills(session.document.id)
    const edit = syncFill()
    if (edit) {
      inputRef.current.drag = drag
      complete(edit)
    }
  }
}
