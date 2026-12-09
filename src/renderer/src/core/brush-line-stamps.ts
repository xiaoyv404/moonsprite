import type { BrushShape, ImageBrush } from '@shared/types-brush'
import type { RgbaColor } from '@shared/types-color'
import { brushStampDimensions, interpolateBrushAngle } from './brush-stamp-geometry'
import { interpolateRgbaColor } from './gradient-color'
import { balancedStairLinePoints, continuousLinePointsWithFixForLineBrush, forEachRasterLinePoint, type PixelLinePoint } from './pixel-line'
import type { BrushLineDynamics } from './tools-brush'
import type { BrushGradientSample } from './tools-pixel-edit'

export interface BrushLineSegment {
  from: PixelLinePoint
  to: PixelLinePoint
  size: number
  color: RgbaColor
  shape: BrushShape
  imageBrush?: ImageBrush | null
  algorithm?: 'raster' | 'balanced'
  dynamics?: Omit<BrushLineDynamics, 'damage'>
}

export interface BrushLineStamp extends PixelLinePoint {
  size: number
  angle: number
  color: RgbaColor
  gradient?: BrushGradientSample
  opacityScale: number
}

const dynamicValue = (from: number | undefined, to: number | undefined, fallback: number, progress: number): number => {
  const start = Number.isFinite(from) ? from! : fallback
  const end = Number.isFinite(to) ? to! : fallback
  return start + (end - start) * progress
}

/** Visit stamps in paint order. Spacing resets for each input segment and both endpoints always paint. */
export function forEachBrushLineStamp({ from, to, size, color, shape, imageBrush = null, algorithm, dynamics }: BrushLineSegment, visit: (stamp: BrushLineStamp) => void): void {
  let stepsSinceStamp = 0
  let lastStampedSize: number | null = null
  const sample = (x: number, y: number, index: number, lastIndex: number): void => {
    const progress = lastIndex === 0 ? 1 : index / lastIndex
    const pointSize = Math.max(1, Math.round(dynamicValue(dynamics?.fromSize, dynamics?.toSize, size, progress)))
    const angle = interpolateBrushAngle(dynamics?.fromAngle ?? 0, dynamics?.toAngle ?? 0, progress)
    const geometryAngle = pointSize <= 1 || !imageBrush && shape === 'round' ? 0 : angle
    const dimensions = brushStampDimensions(pointSize, imageBrush, geometryAngle, shape)
    const spacing = shape === 'line' ? 1 : Math.max(1, Math.floor(Math.max(dimensions.width, dimensions.height) / 16))
    if (index > 0) stepsSinceStamp++
    if (index !== 0 && index !== lastIndex && pointSize === lastStampedSize && stepsSinceStamp < spacing) return
    stepsSinceStamp = 0
    lastStampedSize = pointSize
    const pointColor = dynamics?.fromColor || dynamics?.toColor
      ? interpolateRgbaColor(dynamics.fromColor ?? dynamics.toColor ?? color, dynamics.toColor ?? dynamics.fromColor ?? color, progress)
      : color
    const gradient = dynamics?.gradient
    visit({ x, y, size: pointSize, angle, color: pointColor,
      opacityScale: dynamicValue(dynamics?.fromOpacityScale, dynamics?.toOpacityScale, 1, progress),
      gradient: gradient && { startColor: gradient.startColor, endColor: gradient.endColor, dither: gradient.dither,
        gradientAmount: dynamicValue(gradient.fromAmount, gradient.toAmount, 0, progress) }
    })
  }
  const maximumSize = Math.max(1, Math.round(Math.max(size, dynamics?.fromSize ?? size, dynamics?.toSize ?? size)))
  const startAngle = Number.isFinite(dynamics?.fromAngle) ? dynamics!.fromAngle! : 0
  const endAngle = Number.isFinite(dynamics?.toAngle) ? dynamics!.toAngle! : startAngle
  // The line brush's extra cardinal step closes pinholes between diagonal centers.
  const continuous = shape === 'line' && maximumSize > 1 && (Math.abs(startAngle % 180) >= 0.0001 || Math.abs(endAngle % 180) >= 0.0001)
  if (continuous || algorithm === 'balanced') {
    const points = continuous ? continuousLinePointsWithFixForLineBrush(from, to) : balancedStairLinePoints(from, to)
    for (let i = 0; i < points.length; i++) sample(points[i].x, points[i].y, i, points.length - 1)
    return
  }
  const lastIndex = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y))
  let index = 0
  forEachRasterLinePoint(from, to, (x, y) => sample(x, y, index++, lastIndex))
}
