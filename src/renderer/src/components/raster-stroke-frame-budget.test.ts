import { expect, it } from 'vitest'
import { MAX_SAMPLES_PER_MOVE, MIN_SAMPLES_PER_MOVE, StrokeFrameBudget } from './raster-stroke-frame-budget'

function calibrated(hz: number, frames = 12) {
  const budget = new StrokeFrameBudget()
  for (let i = 0; i <= frames; i++) budget.observe(i * 1000 / hz)
  return budget
}

it('allows more samples per move on a slower display for the same brush cost', () => {
  const fast = calibrated(240), slow = calibrated(60)
  expect(fast.frameMs()).toBeCloseTo(1000 / 240)
  expect(slow.frameMs()).toBeCloseTo(1000 / 60)
  expect(fast.samplesPerMove(0.05)).toBe(41)
  expect(slow.samplesPerMove(0.05)).toBe(166)
})

it('spends only part of a frame so publishing and input keep the remainder', () => {
  expect(calibrated(60).samplesPerMove(1)).toBe(8)
})

it('ignores one stalled frame when estimating the sustainable interval', () => {
  const budget = calibrated(60)
  budget.observe(1000)
  budget.observe(1400)
  for (let i = 0; i < 10; i++) { budget.observe(1400 + i * 1000 / 60) }
  expect(budget.frameMs()).toBeCloseTo(1000 / 60)
})

it('assumes 60 Hz and makes minimal progress before any frame is observed', () => {
  const budget = new StrokeFrameBudget()
  expect(budget.calibrated).toBe(false)
  expect(budget.frameMs()).toBeCloseTo(1000 / 60)
  // It still budgets against the assumed 60 Hz frame rather than stalling at one sample.
  expect(budget.samplesPerMove(0.2)).toBe(41)
})

it('follows a display that changes rate, using recent frames rather than the oldest ones', () => {
  const budget = calibrated(240)
  expect(budget.samplesPerMove(0.05)).toBe(41)
  // The window later runs at 60 Hz; the budget must grow within a few frames.
  let now = 1000
  for (let i = 0; i < 12; i++) { budget.observe(now); now += 1000 / 60 }
  expect(budget.frameMs()).toBeCloseTo(1000 / 60)
  expect(budget.samplesPerMove(0.05)).toBe(166)
})

it('shrinks the batch when the brush becomes more expensive mid-stroke', () => {
  const budget = calibrated(240)
  expect(budget.samplesPerMove(0.05)).toBe(41)
  expect(budget.samplesPerMove(0.2)).toBe(10)
  expect(budget.samplesPerMove(2)).toBe(1)
})

it('always makes progress for an expensive brush and caps a very cheap one', () => {
  expect(calibrated(240).samplesPerMove(50)).toBe(MIN_SAMPLES_PER_MOVE)
  expect(calibrated(240).samplesPerMove(0.0001)).toBe(MAX_SAMPLES_PER_MOVE)
  expect(calibrated(240).samplesPerMove(0)).toBe(MIN_SAMPLES_PER_MOVE)
  expect(calibrated(240).samplesPerMove(Number.NaN)).toBe(MIN_SAMPLES_PER_MOVE)
})
