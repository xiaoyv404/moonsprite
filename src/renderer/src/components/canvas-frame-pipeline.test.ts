import { expect, it, vi } from 'vitest'
import { CanvasFramePipeline } from './canvas-frame-pipeline'

function setup() {
  const frames = new Map<number, () => void>(), calls: string[] = []
  let id = 0, version = 1, visible = true
  const capture = vi.fn(() => version)
  const scene = vi.fn((v: number) => { calls.push(`scene:${v}`); return () => calls.push(`published:${v}`) })
  const pipeline = new CanvasFramePipeline({
    requestFrame: run => { frames.set(++id, run); return id }, cancelFrame: n => { frames.delete(n) },
    queued: () => null, started: () => {}, visible: () => visible, capture, scene,
    selection: v => calls.push(`selection:${v}`), brush: v => calls.push(`brush:${v}`), hoverStatus: v => calls.push(`status:${v}`)
  })
  const tick = () => { const next = frames.entries().next().value!; frames.delete(next[0]); next[1]() }
  return { pipeline, calls, frames, capture, scene, tick, update: () => ++version, hide: () => { visible = false } }
}

it('coalesces scene and surface requests, captures at delivery, and publishes after both overlays', () => {
  const { pipeline, calls, frames, update, capture, tick } = setup()
  for (let i = 0; i < 30; ++i) { pipeline.request('hover-status'); pipeline.request('brush') }
  pipeline.request('scene'); pipeline.request('selection'); update()
  expect(frames.size).toBe(1); tick()
  expect(capture).toHaveBeenCalledTimes(1)
  expect(calls).toEqual(['scene:2', 'selection:2', 'brush:2', 'published:2'])
})

it('keeps independent surface requests off the scene path and cancels hidden work', () => {
  const { pipeline, calls, frames, hide, tick } = setup()
  pipeline.request('hover-status'); pipeline.request('brush'); tick()
  expect(calls).toEqual(['brush:1', 'status:1'])
  pipeline.request('selection'); pipeline.cancel(); expect(frames.size).toBe(0)
  pipeline.request('scene'); hide(); tick(); expect(calls).toHaveLength(2)
})

it('synchronous resize consumes the pending batch; publication reentry renders on the next tick', () => {
  const { pipeline, calls, frames, scene, tick, update } = setup()
  scene.mockImplementationOnce(v => { calls.push(`scene:${v}`); return () => { update(); pipeline.presentNow(); return calls.push('done') } })
  pipeline.request('scene'); pipeline.presentNow()
  expect(calls).toEqual(['scene:1', 'selection:1', 'brush:1', 'done'])
  expect(frames.size).toBe(1); tick()
  expect(calls.slice(4)).toEqual(['scene:2', 'selection:2', 'brush:2', 'published:2'])
  expect(frames.size).toBe(0)
})
