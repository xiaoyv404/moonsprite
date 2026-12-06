import { bench, describe } from 'vitest'
import { unboundedShapePreview } from './shape-preview'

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
