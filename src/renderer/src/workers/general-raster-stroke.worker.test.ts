import { afterEach, expect, it, vi } from 'vitest'
import type { GeneralStrokeReply, GeneralStrokeRequest } from '../components/canvas-general-raster-worker-protocol'

const patch = (n: number): GeneralStrokeReply => ({ type: 'patch', rect: { x: n, y: 0, width: 1, height: 1 },
  points: { count: 1, indices: Uint32Array.of(n), before: Uint32Array.of(0), after: Uint32Array.of(1) } })

async function load() {
  vi.resetModules()
  const sent: Array<[GeneralStrokeReply, Transferable[] | undefined]> = []
  const scope: { postMessage(reply: GeneralStrokeReply, options: { transfer: Transferable[] }): void; onmessage: ((event: MessageEvent<GeneralStrokeRequest>) => void) | null } = {
    postMessage(reply, options) { sent.push([reply, options.transfer]) }, onmessage: null
  }
  vi.stubGlobal('self', scope)
  const replies: GeneralStrokeReply[] = []
  const iterator = (): IterableIterator<GeneralStrokeReply> => (function* () { for (const item of replies.splice(0)) yield item })()
  const engine = { stamp: iterator, move: iterator, hasFinalChanges: () => true, load() {}, layer: { pixels: new Uint8ClampedArray(4) } }
  vi.doMock('../components/canvas-general-raster-worker-engine', () => ({ GeneralRasterStrokeEngine: class { constructor() { return engine } } }))
  await import('../workers/general-raster-stroke.worker')
  return { sent, replies, handler: (event: GeneralStrokeRequest) => scope.onmessage!({ data: event } as MessageEvent<GeneralStrokeRequest>) }
}

afterEach(() => vi.unstubAllGlobals())

it('flushes a bounded slice before painting the rest of a long move', async () => {
  const { sent, replies, handler } = await load()
  handler({ type: 'prepare', start: {} as never, reuse: false })
  handler({ type: 'start' })
  sent.length = 0
  // One move produces two slices: three patches, a boundary, then two more.
  replies.push(patch(0), patch(1), patch(2), { type: 'slice' }, patch(3), patch(4), { type: 'ready', last: { x: 1, y: 1 } })
  handler({ type: 'move', move: {} as never })
  // The slice boundary stops the batch; nothing else is painted until acknowledged.
  expect(sent.map(([reply]) => reply.type === 'patch-batch' ? reply.patches.map(item => item.points.indices[0]) : reply.type)).toEqual([[0, 1, 2]])
  handler({ type: 'ack' })
  expect(sent.map(([reply]) => reply.type === 'patch-batch' ? reply.patches.map(item => item.points.indices[0]) : reply.type)).toEqual([[0, 1, 2], [3, 4]])
  handler({ type: 'ack' })
  expect(sent.map(([reply]) => reply.type === 'patch-batch' ? reply.patches.map(item => item.points.indices[0]) : reply.type)).toEqual([[0, 1, 2], [3, 4], 'ready'])
})

it('publishes up to sixteen patches per acknowledgement and keeps the following reply', async () => {
  const { sent, replies, handler } = await load()
  handler({ type: 'prepare', start: {} as never, reuse: false })
  replies.push(...Array.from({ length: 20 }, (_, i) => patch(i)), { type: 'ready', last: { x: 1, y: 1 } })
  handler({ type: 'start' })
  expect(sent).toHaveLength(1)
  const [first, transfer] = sent[0]
  expect(first.type).toBe('patch-batch')
  if (first.type !== 'patch-batch') throw Error('Expected a patch batch')
  expect(first.patches.map(item => item.points.indices[0])).toEqual(Array.from({ length: 16 }, (_, i) => i))
  expect(transfer).toHaveLength(48)
  replies.push(...Array.from({ length: 4 }, (_, i) => patch(20 + i)))
  handler({ type: 'ack' })
  expect(sent).toHaveLength(2)
  const second = sent[1][0]
  // Twenty patches were queued: sixteen in the first batch, the remaining four here.
  expect(second.type === 'patch-batch' && second.patches.map(item => item.points.indices[0])).toEqual([16, 17, 18, 19])
  handler({ type: 'ack' })
  // The ready reply is held behind the patches and published once, on its own.
  expect(sent[2][0].type).toBe('ready')
  expect(sent).toHaveLength(3)
})
