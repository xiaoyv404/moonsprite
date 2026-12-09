import { describe, expect, it } from 'vitest'
import { forEachBrushLineStamp, type BrushLineSegment, type BrushLineStamp } from './brush-line-stamps'

const color = { r: 12, g: 34, b: 56, a: 78 }
const collect = (options: Partial<BrushLineSegment>) => {
  const stamps: BrushLineStamp[] = []
  forEachBrushLineStamp({ from: { x: 0, y: 0 }, to: { x: 7, y: 0 }, color, shape: 'round', size: 64, ...options }, stamp => stamps.push(stamp))
  return stamps
}

describe('line stamp enumeration', () => {
  it('resets spacing at segment endpoints and forces whole-pixel size changes', () => {
    expect(collect({}).map(stamp => stamp.x)).toEqual([0, 4, 7])
    expect(collect({ dynamics: { fromSize: 64, toSize: 66 } }).map(({ x, size }) => [x, size]))
      .toEqual([[0, 64], [2, 65], [6, 66], [7, 66]])
  })

  it('uses endpoint dynamics on a stationary sample and interpolates through the shortest turn', () => {
    const dynamics = { fromSize: 1, toSize: 3, fromOpacityScale: 0, toOpacityScale: 0.75, fromAngle: 359, toAngle: 1,
      fromColor: { ...color, a: 0 }, toColor: color, gradient: { fromAmount: 0.1, toAmount: 0.8, startColor: color, endColor: color, dither: 'none' as const } }
    const stamps = collect({ to: { x: 0, y: 0 }, dynamics })
    expect(stamps).toHaveLength(1)
    expect(stamps[0]).toMatchObject({ size: 3, opacityScale: 0.75, angle: 361, color, gradient: { gradientAmount: 0.8 } })
    expect(collect({ to: { x: 2, y: 0 }, dynamics })[1]).toMatchObject({ x: 1, angle: 360, opacityScale: 0.375, size: 2, color: { ...color, a: 39 } })
  })

  it('emits cardinal bridges for rotated line brushes even in balanced mode', () => {
    const samples = collect({ shape: 'line', algorithm: 'balanced', size: 9, to: { x: 2, y: 2 }, dynamics: { fromAngle: 45, toAngle: 45 } })
    expect(samples.map(({ x, y }) => [x, y])).toEqual([[0, 0], [1, 0], [1, 1], [2, 1], [2, 2]])
  })

  it('reverses the same balanced staircase for a backward stroke', () => {
    const samples = collect({ from: { x: 5, y: 2 }, to: { x: 0, y: 0 }, size: 1, algorithm: 'balanced' })
    expect(samples.map(({ x, y }) => [x, y])).toEqual([[5, 2], [4, 2], [3, 1], [2, 1], [1, 0], [0, 0]])
  })
})
