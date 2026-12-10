import { expect, it } from 'vitest'
import { STROKE_SAMPLES_PER_MOVE, takeStrokeSamples } from './canvas-general-raster-worker-batch'
import type { GeneralStrokeMove } from './canvas-general-raster-worker-protocol'

const sample = (x: number) => ({ sample: { clientX: x, clientY: x, pointerType: 'mouse', pressure: undefined, previousPressure: undefined, pressureAvailable: false },
  points: { local: { x, y: x }, repeated: { x, y: x }, offset: { x: 0, y: 0 } } }) as unknown as GeneralStrokeMove['samples'][number]
const queue = (...sizes: number[]): GeneralStrokeMove[] => sizes.map((size, index) => ({ pointerType: 'mouse', samples: Array.from({ length: size }, (_, i) => sample(index * 100 + i)) }))

it('merges consecutive moves into one batch without reordering samples', () => {
  const moves = queue(2, 3, 1)
  const batch = takeStrokeSamples(moves, 0, 100)!
  expect(batch.nextMove).toBe(3)
  expect(batch.remainder).toBeUndefined()
  expect(batch.samples.map(s => s.points!.local.x)).toEqual([0, 1, 100, 101, 102, 200])
})

it('stops at the sample cap and leaves the rest of the entry for the next batch', () => {
  const moves = queue(2, 4, 2)
  const first = takeStrokeSamples(moves, 0, 3)!
  expect(first.nextMove).toBe(2)
  expect(first.samples.map(s => s.points!.local.x)).toEqual([0, 1, 100])
  expect(first.remainder?.samples.map(s => s.points!.local.x)).toEqual([101, 102, 103])
  moves[1] = first.remainder!
  const second = takeStrokeSamples(moves, first.nextMove - 1, 3)!
  expect(second.samples.map(s => s.points!.local.x)).toEqual([101, 102, 103])
  expect(second.nextMove).toBe(2)
})

it('never mixes pointer types in one message', () => {
  const moves: GeneralStrokeMove[] = [{ pointerType: 'mouse', samples: [sample(1)] }, { pointerType: 'pen', samples: [sample(2)] }]
  const batch = takeStrokeSamples(moves, 0, 512)!
  expect(batch.samples).toHaveLength(1)
  expect(batch.nextMove).toBe(1)
})

it('drains a long backlog without a round trip per sample', () => {
  const moves = queue(...Array.from({ length: 922 }, () => 1))
  let cursor = 0, messages = 0, delivered = 0
  while (cursor < moves.length) {
    const batch = takeStrokeSamples(moves, cursor, STROKE_SAMPLES_PER_MOVE)!
    cursor = batch.nextMove
    delivered += batch.samples.length
    messages++
  }
  expect(messages).toBe(1)
  expect(delivered).toBe(922)
})

it('returns nothing when the queue is exhausted', () => {
  expect(takeStrokeSamples([], 0, 10)).toBeNull()
  expect(takeStrokeSamples(queue(1), 1, 10)).toBeNull()
})
