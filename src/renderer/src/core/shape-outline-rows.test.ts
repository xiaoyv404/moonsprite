import { expect, it } from 'vitest'
import { rotatedShapePixelPoints } from './tools-shapes'

it.each(['ellipse', 'rectangle'] as const)('matches the independent filled outer minus inner raster for %s', kind => {
  const key = (p: { x: number; y: number }) => `${p.x},${p.y}`
  for (const angle of [0, 17, 35, 45, 90, -132]) for (const r of [0, 5, 40]) for (const size of [2, 4, 64]) {
    for (const bounds of [{ x: 3, y: 4, width: 31, height: 24 }, { x: -8, y: 8, width: 24, height: 17 }, { x: 9, y: -1, width: 5, height: 38 }]) {
      const inner = { x: bounds.x + size, y: bounds.y + size, width: bounds.width - size * 2, height: bounds.height - size * 2 }
      const hole = new Set(inner.width < 1 || inner.height < 1 ? [] : rotatedShapePixelPoints(inner, kind, 32, 28, angle, Math.max(0, r - size)).map(key))
      const expected = rotatedShapePixelPoints(bounds, kind, 32, 28, angle, r).map(key).filter(k => !hole.has(k))
      const output = rotatedShapePixelPoints(bounds, `${kind}-outline`, 32, 28, angle, r, size).map(key)
      expect(output.sort(), JSON.stringify({ angle, r, size, bounds })).toEqual(expected.sort())
    }
  }
})
