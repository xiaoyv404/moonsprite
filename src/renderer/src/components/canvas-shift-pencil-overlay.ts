import { deviceAlignedPixelRect, type CanvasDeviceScale, type CanvasRenderPlan } from '@/core/canvas-render-plan'
import { hasSymmetry } from '@/core/symmetry'
import { tileRepeatLinePoints } from '@/core/tilemap'
import { brushPathStampPoints } from '@/core/tools-brush'
import { resolveLayerCanvasColor } from '@/core/document-model'
import type { DocumentSession } from '@/store/workspace-types'
import { brushBaseAngle } from './canvas-stage-helpers'
import { solidBrushPathSpans } from './canvas-solid-brush-path'
import type { CanvasOverlayDamage } from './canvas-overlay-damage'

type Point = { x: number; y: number }
export interface ShiftOverlayConfig {
  enabled: boolean
  balanced: boolean
  segment: (from: Point, to: Point) => { from: Point; to: Point }
}

/** Opaque pencil on an ordinary standalone layer doesn't depend on the pixels below it. */
export function canOverlayShiftPencil(s: DocumentSession): boolean {
  const d = s.document, layer = d.layers[0]
  return s.tool === 'pencil' && s.inkMode === 'simple' && s.brushOpacity === 100 && s.primaryColor.a === 255 && !!s.lastPencilPoint
    && !s.selection && !s.pendingPaste && !s.freeTransformActive && !hasSymmetry(s.symmetryAxes)
    && !s.activeLayerMaskId && !s.layerMaskIsolatedView && !s.selectedGroupIds.length && s.selectedLayerIds.includes(layer?.id)
    && d.layers.length === 1 && layer.id === d.activeLayerId && layer.visible && !layer.locked && !layer.kind && !layer.groupId
    && !layer.clippingMask && !layer.layerStyles && layer.opacity === 1 && layer.blendMode === 'normal' && !d.animation?.layerMasks?.length
    && !d.animation?.groupMasks?.length && d.colorMode === 'rgba' && (d.pixelFormat ?? 'rgba32') === 'rgba32'
    && (s.brushShape === 'round' || (s.brushShape === 'square' && brushBaseAngle(s) % 90 === 0))
}

export function drawShiftPencilOverlay(ctx: CanvasRenderingContext2D, s: DocumentSession, to: Point, config: ShiftOverlayConfig,
  plan: CanvasRenderPlan, zoom: number, scale: CanvasDeviceScale, optimized: boolean, damage: CanvasOverlayDamage): void {
  const d = s.document, line = config.segment(s.lastPencilPoint!, to), angle = brushBaseAngle(s)
  const points = tileRepeatLinePoints(line.from, line.to, d.width, d.height, 'off', config.balanced ? 'balanced' : 'raster')
  const centers = brushPathStampPoints(points, s.brushSize, null, angle, s.brushShape)
  const color = resolveLayerCanvasColor(d, d.layers[0], s.primaryColor)
  ctx.fillStyle = `rgb(${color.r} ${color.g} ${color.b})`
  ctx.beginPath()
  for (const row of solidBrushPathSpans(centers, s.brushSize, s.brushShape, angle, optimized, d.width, d.height, plan)) {
    const first = deviceAlignedPixelRect(plan.originX, plan.originY, zoom, row.left, row.y, scale)
    const last = deviceAlignedPixelRect(plan.originX, plan.originY, zoom, row.right, row.y, scale)
    const width = last.x + last.width - first.x
    ctx.rect(first.x, first.y, width, first.height)
    damage.include({ ...first, width }, scale, 1)
  }
  ctx.fill()
}
