import { bench, describe } from 'vitest'
import { unboundedOutlineRows, unboundedShapePreview } from './shape-preview'

// Isolate the geometry generated on each drag frame, before layer sampling or canvas draws.
describe('512×512 rectangle drag preview geometry', () => {
  const bounds = { x: 32, y: 32, width: 512, height: 512 }
  for (const width of [1, 2, 16, 64]) {
    bench(`${width}px outline`, () => {
      const points = unboundedShapePreview(bounds, 'rectangle-outline', 0, 0, width)
      if (points.length !== 512 ** 2 - (512 - 2 * width) ** 2) throw new Error('unexpected outline area')
    }, { time: 500, iterations: 10 })
  }
})

describe('512×512 related shape drag preview geometry', () => {
  const bounds = { x: 32, y: 32, width: 512, height: 512 }
  for (const [name, kind, angle, radius] of [
    ['ellipse', 'ellipse-outline', 0, 0],
    ['rounded rectangle', 'rectangle-outline', 0, 48],
    ['rotated rectangle', 'rectangle-outline', 35, 0],
    ['filled ellipse contour control', 'ellipse', 0, 0]
  ] as const) for (const width of [1, 2, 64]) {
    bench(`${name} / ${width}px`, () => {
      if (!unboundedShapePreview(bounds, kind, angle, radius, width).length) throw new Error('missing contour')
    }, { time: 500, iterations: 10 })
  }
})

describe('512×512 opaque 64px drag preview rows', () => {
  const bounds = { x: 32, y: 32, width: 512, height: 512 }
  for (const [kind, angle, radius] of [['rectangle-outline', 0, 0], ['rectangle-outline', 0, 48],
    ['rectangle-outline', 35, 0], ['ellipse-outline', 0, 0]] as const) {
    bench(`${kind} angle=${angle} radius=${radius}`, () => {
      if (!unboundedOutlineRows(bounds, kind, angle, radius, 64)?.length) throw new Error('missing rows')
    }, { time: 500, iterations: 10 })
  }
})
