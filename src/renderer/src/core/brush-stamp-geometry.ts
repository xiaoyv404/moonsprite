import type { BrushShape, ImageBrush } from '@shared/types-brush'

/** Interpolates signed brush angles through the shortest turn. */
export function interpolateBrushAngle(from: number, to: number, progress: number): number {
  const delta = ((to - from + 540) % 360) - 180
  return from + delta * progress
}

/** The footprint shared by painting and the canvas preview. */
export function brushStampDimensions(size: number, imageBrush: ImageBrush | null = null, angle = 0, shape: BrushShape = 'square'): { width: number; height: number } {
  const base = imageBrush?.intrinsicSize
    ? { width: Math.max(1, imageBrush.width), height: Math.max(1, imageBrush.height) }
    : { width: Math.max(1, Math.round(size)), height: Math.max(1, Math.round(size)) }
  if (Math.abs(angle % 360) < 0.0001 || shape === 'line' && !imageBrush) return base
  const radians = angle * Math.PI / 180
  const cosine = Math.abs(Math.cos(radians))
  const sine = Math.abs(Math.sin(radians))
  return {
    width: Math.max(1, Math.ceil(base.width * cosine + base.height * sine - 1e-9)),
    height: Math.max(1, Math.ceil(base.width * sine + base.height * cosine - 1e-9))
  }
}
