import { expect, it, vi } from 'vitest'
import { cancelPendingSolidFills, deferRasterHistory, enqueueRasterGesture, enqueueRasterStroke, enqueueSolidFill, pendingRasterEditsDone } from './pending-solid-fill'

it('orders a released stroke, undo and the next stroke despite a tool switch cancelling bucket fills', async () => {
  const order: string[] = []
  let release!: () => void
  const first = enqueueRasterStroke('stroke-order', {}, async signal => {
    expect(pendingRasterEditsDone('stroke-order')).toBeInstanceOf(Promise)
    await new Promise<void>(resolve => { release = resolve })
    expect(signal.aborted).toBe(false)
    order.push('first')
  })
  const fill = enqueueSolidFill('stroke-order', {}, () => { order.push('fill') })
  const undo = () => {
    if (!deferRasterHistory('stroke-order', undo)) order.push('undo')
  }
  undo()
  const second = enqueueRasterStroke('stroke-order', {}, () => { order.push('second') })
  expect(cancelPendingSolidFills('stroke-order')).toBe(true)
  expect(fill.signal.aborted).toBe(true)
  expect(first.signal.aborted || second.signal.aborted).toBe(false)
  const saving = pendingRasterEditsDone('stroke-order')!.then(() => order.push('save'))
  release()
  await saving
  expect(order).toEqual(['first', 'undo', 'second', 'save'])
  expect(pendingRasterEditsDone('stroke-order')).toBeNull()
})

it('publishes raster work spawned by a delayed gesture before later history or snapshots', async () => {
  const order: string[] = []
  let release!: () => void, finish!: () => void
  const id = 'deferred-pointer'
  enqueueRasterStroke(id, {}, () => new Promise<void>(resolve => { release = resolve }))
  enqueueRasterGesture(id, {}, async (_signal, dispatch) => {
    await Promise.resolve()
    dispatch(() => enqueueRasterStroke(id, {}, async () => {
      await new Promise<void>(resolve => { finish = resolve })
      order.push('stroke')
    }))
    order.push('up')
    finish()
  })
  deferRasterHistory(id, () => { order.push('undo') })
  release()
  await pendingRasterEditsDone(id)
  expect(order).toEqual(['up', 'stroke', 'undo'])
})

it('reports a failed stroke to its owner and runs the next queued edit', async () => {
  let release!: () => void
  enqueueSolidFill('stroke-failure', {}, () => new Promise<void>(resolve => { release = resolve }))
  const onError = vi.fn()
  const error = new Error('worker unavailable')
  enqueueRasterStroke('stroke-failure', {}, () => { throw error }, onError)
  const next = vi.fn()
  enqueueRasterStroke('stroke-failure', {}, next)
  release()
  await pendingRasterEditsDone('stroke-failure')
  expect(onError).toHaveBeenCalledWith(error)
  expect(next).toHaveBeenCalledOnce()
})
