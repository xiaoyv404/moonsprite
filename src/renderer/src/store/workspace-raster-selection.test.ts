import { beforeEach, expect, it } from 'vitest'
import { animationCelKey, animationLayerAtFrame, ensureAnimationDocument } from '@/core/animation'
import { createDocument, createLayer, getActiveLayer } from '@/core/document'
import { beginPixelEdit, recordPixel } from '@/core/history'
import { enqueueRasterStroke, hasPendingRasterSelection, markRasterInputReleased, pendingRasterEditsDone } from '@/core/pending-solid-fill'
import { readSurfacePackedLocal } from '@/core/runtime-raster'
import { useWorkspace } from './workspace'

beforeEach(() => {
  localStorage.clear()
  useWorkspace.setState({ sessions: [], activeId: null, message: null, dialog: null })
})

const color = 0xff445566
function queueStroke(document: ReturnType<typeof createDocument>) {
  const layer = getActiveLayer(document)
  let finish!: () => void
  const wait = new Promise<void>(resolve => { finish = resolve })
  const controller = enqueueRasterStroke(document.id, {}, async () => {
    await wait
    const edit = beginPixelEdit(layer.id)
    recordPixel(document, layer, edit, 0, color)
    useWorkspace.getState().commitPixelEdit(edit, 'queued draw', undefined, document.id)
  })
  return { finish, controller }
}

it('activates a split pane synchronously and commits the released stroke to its previous document history', async () => {
  const source = createDocument('source', 4, 4, 'rgba')
  const other = createDocument('other', 4, 4, 'rgba')
  const commands = useWorkspace.getState()
  commands.addSession(source)
  commands.addSession(other)
  const destinationLayer = getActiveLayer(other)
  const existing = beginPixelEdit(destinationLayer.id)
  recordPixel(other, destinationLayer, existing, 0, 0xff112233)
  commands.commitPixelEdit(existing, 'other drawing')
  commands.setActive(source.id)
  const stroke = queueStroke(source)
  markRasterInputReleased(stroke.controller)
  commands.setActive(other.id)
  expect(useWorkspace.getState().activeId).toBe(other.id)
  stroke.finish()
  await pendingRasterEditsDone(source.id)
  const [first, second] = useWorkspace.getState().sessions
  expect(first.history.latestUndoEntry?.label).toBe('queued draw')
  expect(second.history.latestUndoEntry?.label).toBe('other drawing')
  expect(readSurfacePackedLocal(destinationLayer, 0, 0)).toBe(0xff112233)
  commands.setActive(source.id)
  expect(readSurfacePackedLocal(getActiveLayer(source), 0, 0)).toBe(color)
  commands.undo()
  expect(readSurfacePackedLocal(getActiveLayer(source), 0, 0)).toBe(0)
  commands.redo()
  expect(readSurfacePackedLocal(getActiveLayer(source), 0, 0)).toBe(color)
})

it('switches timeline cells after a released stroke and leaves the destination cel untouched', async () => {
  const document = createDocument('cells', 4, 4, 'rgba')
  const source = getActiveLayer(document)
  const other = createLayer('other', 4, 4, 'rgba')
  document.layers.push(other)
  const timeline = ensureAnimationDocument(document)
  const firstFrame = timeline.activeFrameId
  timeline.frames.push({ id: 'next', duration: 100 })
  const commands = useWorkspace.getState()
  commands.addSession(document)
  const stroke = queueStroke(document)
  markRasterInputReleased(stroke.controller)
  commands.selectAnimationCell(animationCelKey(other.id, 'next'))
  expect(hasPendingRasterSelection(document.id)).toBe(true)
  expect(timeline.activeFrameId).toBe(firstFrame)
  expect(document.activeLayerId).toBe(source.id)
  stroke.finish()
  await pendingRasterEditsDone(document.id)
  expect(timeline.activeFrameId).toBe('next')
  expect(document.activeLayerId).toBe(other.id)
  expect(readSurfacePackedLocal(other, 0, 0)).toBe(0)
  expect(readSurfacePackedLocal(animationLayerAtFrame(document, source.id, firstFrame)!, 0, 0)).toBe(color)
  commands.undo()
  expect(document.activeLayerId).toBe(source.id)
  expect(timeline.activeFrameId).toBe(firstFrame)
  expect(readSurfacePackedLocal(source, 0, 0)).toBe(0)
})

it('honors a queued layer selection in its source tab when another pane becomes active', async () => {
  const source = createDocument('source', 4, 4, 'rgba')
  const other = createDocument('other', 4, 4, 'rgba')
  const next = createLayer('next', 4, 4, 'rgba')
  source.layers.push(next)
  const commands = useWorkspace.getState()
  commands.addSession(other)
  commands.addSession(source)
  const stroke = queueStroke(source)
  markRasterInputReleased(stroke.controller)
  commands.selectLayer(next.id)
  commands.setActive(other.id)
  stroke.finish()
  await pendingRasterEditsDone(source.id)
  expect(useWorkspace.getState().activeId).toBe(other.id)
  expect(source.activeLayerId).toBe(next.id)
  expect(readSurfacePackedLocal(next, 0, 0)).toBe(0)
})

it('immediately switches layers when the only pending stroke is still open', async () => {
  const document = createDocument('held', 4, 4, 'rgba')
  const other = createLayer('other', 4, 4, 'rgba')
  document.layers.push(other)
  const commands = useWorkspace.getState()
  commands.addSession(document)
  let cancel!: () => void
  enqueueRasterStroke(document.id, {}, () => new Promise<void>(resolve => { cancel = resolve }))
  commands.selectLayer(other.id)
  expect(document.activeLayerId).toBe(other.id)
  cancel()
  await pendingRasterEditsDone(document.id)
})
