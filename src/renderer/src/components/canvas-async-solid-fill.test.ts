import { renderHook } from '@testing-library/react'
import { useCanvasInteractionCancel } from './useCanvasInteractionCancel'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CanvasInputState } from '@/core/canvas-input-controller'
import { beginCanvasToolGesture, clearCanvasToolGestures } from '@/core/canvas-tool-gesture-lock'
import { createDocument, readLayerPacked, writeLayerColor } from '@/core/document-model'
import { requestSolidFill, type SolidFillResult } from '@/core/async-solid-fill'
import { enqueueSolidFill, pendingSolidFillsDone } from '@/core/pending-solid-fill'
import { packColor } from '@/core/raster'
import { computeSolidFill } from '@/workers/solid-fill.worker'
import { useWorkspace } from '@/store/workspace'
import { createFillCanvasInput } from './canvas-input-fill'

vi.mock('@/core/async-solid-fill', () => ({ requestSolidFill: vi.fn() }))
const red = { r: 220, g: 0, b: 0, a: 255 }
const blue = { r: 0, g: 0, b: 220, a: 255 }
const requests: { finish(): void; fail(): void; signal: AbortSignal }[] = []
beforeEach(() => {
  vi.stubGlobal('Worker', class {})
  localStorage.clear()
  useWorkspace.setState({ sessions: [], activeId: null })
  requests.length = 0
  vi.mocked(requestSolidFill).mockImplementation((args, signal) => {
    const result = computeSolidFill(args)
    return new Promise<SolidFillResult | null>((resolve, reject) => requests.push({
      finish: () => resolve(result), fail: () => reject(new Error('worker failed')), signal
    }))
  })
})
afterEach(() => { vi.unstubAllGlobals(); clearCanvasToolGestures(); useWorkspace.setState({ sessions: [], activeId: null }) })

function setup(size = 512) {
  const doc = createDocument('bucket', size, size, 'rgba', false)
  useWorkspace.getState().addSession(doc)
  useWorkspace.getState().setTool('fill')
  const layer = doc.layers[0]
  const inputRef = { current: new CanvasInputState() }
  const canvas = document.createElement('canvas')
  const input = createFillCanvasInput({ inputRef, draw: vi.fn(), t: (key: string) => key } as unknown as Parameters<typeof createFillCanvasInput>[0])
  const current = () => useWorkspace.getState().sessions.find(item => item.document === doc)!
  const click = (color = red) => input.beginFill({ session: current(), state: useWorkspace.getState(), canEditLayer: true, tilemapPixelEditBlocked: false,
    fillKind: 'bucket', point: { x: 0, y: 0 }, activeBrushImage: null, activeBrushTexture: 'solid', activeBrushPaintMode: 'paint',
    tilemapEditDragState: {}, event: { currentTarget: canvas, button: 0, pointerId: 3 } as React.PointerEvent<HTMLCanvasElement>, gradientType: 'linear',
    editableLayer: layer, activeColor: () => color, pixelEditSelection: current().selection, proceduralAntialiasStrength: 0 })
  return { doc, layer, canvas, inputRef, click, current, pixel: () => readLayerPacked(doc, layer, 0), done: () => pendingSolidFillsDone(doc.id) }
}

it('commits a released click exactly once, then undoes and redoes the complete region', async () => {
  const s = setup()
  s.click()
  expect(requests).toHaveLength(1)
  expect(s.canvas.dataset.fillPending).toBe('true')
  const drag = s.inputRef.current.finish()!
  expect(s.pixel()).toBe(0)
  useWorkspace.getState().undo()
  requests[0].finish()
  await s.done()
  expect(s.inputRef.current.drag).toBeNull()
  expect(drag.fillHistoryEntry).toBeDefined()
  expect(s.canvas.dataset.fillPending).toBeUndefined()
  expect(s.pixel()).toBe(0)
  expect(s.current().history.length).toBe(1)
  useWorkspace.getState().redo()
  expect(readLayerPacked(s.doc, s.layer, 512 * 512 - 1)).toBe(packColor(red))
})

it('reports a failed queued action and runs subsequent clicks before resolving waiters', async () => {
  const s = setup()
  s.click(); s.inputRef.current.finish()
  enqueueSolidFill(s.doc.id, s.inputRef.current, () => { throw new Error('history action failed') })
  s.click(blue); s.inputRef.current.finish()
  requests[0].finish()
  await vi.waitFor(() => expect(requests).toHaveLength(2))
  expect(useWorkspace.getState().message).toBe('history action failed')
  requests[1].finish(); await s.done()
  expect(s.pixel()).toBe(packColor(blue))
})

it('starts the next bucket only after the previous history commit', async () => {
  const s = setup()
  s.click(); s.inputRef.current.finish(); s.click(blue); s.inputRef.current.finish()
  expect(requests).toHaveLength(1)
  requests[0].finish()
  await vi.waitFor(() => expect(requests).toHaveLength(2))
  expect(s.pixel()).toBe(packColor(red))
  requests[1].finish(); await s.done()
  expect(s.pixel()).toBe(packColor(blue))
  useWorkspace.getState().undo(); expect(s.pixel()).toBe(packColor(red))
  useWorkspace.getState().undo(); expect(s.pixel()).toBe(0)
})

it.each(['cancel', 'frame switch', 'close', 'uncommitted edit'] as const)('discards a late result after %s', async reason => {
  const s = setup()
  s.click()
  if (reason === 'cancel') s.inputRef.current.drag!.fillController!.abort()
  if (reason === 'close') useWorkspace.setState({ sessions: [], activeId: null })
  if (reason === 'frame switch') {
    const first = s.doc.animation!.activeFrameId
    useWorkspace.getState().addAnimationFrame()
    useWorkspace.getState().setActiveAnimationFrame(first)
  }
  if (reason === 'uncommitted edit') writeLayerColor(s.doc, s.layer, 0, blue)
  const historyLength = reason === 'close' ? 0 : s.current().history.length
  requests[0].finish(); await s.done()
  expect(s.pixel()).toBe(reason === 'uncommitted edit' ? packColor(blue) : 0)
  if (reason !== 'close') expect(s.current().history.length).toBe(historyLength)
})

it.each(['Escape', 'unmount'] as const)('cancels a released fill on %s', async reason => {
  const s = setup()
  const hook = renderHook(() => useCanvasInteractionCancel({ session: s.current(), inputRef: s.inputRef } as Parameters<typeof useCanvasInteractionCancel>[0]))
  s.click(); s.inputRef.current.finish()
  if (reason === 'Escape') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  else hook.unmount()
  expect(requests[0].signal.aborted).toBe(true)
  requests[0].finish(); await s.done()
  expect(s.pixel()).toBe(0)
  expect(s.current().history.position).toBe(0)
  if (reason === 'Escape') hook.unmount()
})

it('keeps a pending click valid while the user switches to the hand tool', async () => {
  const s = setup()
  s.click(); s.inputRef.current.finish(); useWorkspace.getState().setTool('hand')
  expect(requests[0].signal.aborted).toBe(false)
  requests[0].finish(); await s.done()
  expect(s.pixel()).toBe(packColor(red))
})

it('adds no history entry for an identical color', async () => {
  const s = setup()
  s.click({ r: 0, g: 0, b: 0, a: 0 }); requests[0].finish(); await s.done()
  expect(s.current().history.position).toBe(0)
})

it('uses the captured solid fill on worker failure', async () => {
  const s = setup()
  s.click(); s.inputRef.current.finish(); requests[0].fail(); await s.done()
  expect(s.pixel()).toBe(packColor(red))
  expect(s.current().history.position).toBe(1)
})

it('retains synchronous filling for small documents and selection masks', () => {
  const small = setup(8)
  small.click()
  expect(small.pixel()).toBe(packColor(red))
  const large = setup()
  useWorkspace.getState().setSelection({ x: 0, y: 0, width: 1, height: 1 })
  large.click()
  expect(large.pixel()).toBe(packColor(red))
  expect(readLayerPacked(large.doc, large.layer, 1)).toBe(0)
  expect(requests).toHaveLength(0)
})

it('does not start a fill while another pointer owns an unfinished stroke', () => {
  const s = setup()
  beginCanvasToolGesture(2); beginCanvasToolGesture(3)
  s.click()
  expect(requests).toHaveLength(0)
  expect(s.pixel()).toBe(0)
})
