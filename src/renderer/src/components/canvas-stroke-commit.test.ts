import { expect, it, vi } from 'vitest'
import { createDocument } from '@/core/document-model'
import { beginPixelEdit } from '@/core/history'
import { paintLine } from '@/core/tools-brush'
import { useWorkspace } from '@/store/workspace'
import { createStrokeCanvasInput } from './canvas-input-stroke'
import type { LineAnchorHistory } from './canvas-stage-helpers'

vi.mock('@/platform/usage-statistics', async (original) => ({ ...await original<typeof import('@/platform/usage-statistics')>(), recordUsageDrawingActivity: vi.fn() }))

it('commits a long cropped-layer stroke without treating its retained last sample as a click', () => {
  const doc = createDocument('stroke commit', 2400, 800, 'rgba'), layer = doc.layers[0]
  layer.offsetX = -32
  useWorkspace.setState({ sessions: [], activeId: null }); useWorkspace.getState().addSession(doc)
  const state = useWorkspace.getState(), session = state.sessions[0], edit = beginPixelEdit(layer.id)
  const start = { x: 320, y: 360 }, last = { x: 2050, y: 360 }
  paintLine(doc, layer, edit, start.x, start.y, last.x, last.y, 512, { r: 190, g: 127, b: 63, a: 255 }, null, 'square')
  const anchor = { current: null as LineAnchorHistory | null }
  const input = createStrokeCanvasInput({ compositeCacheRef: { current: {retainLivePreview() {}} }, lineAnchorHistoryRef: anchor, t: (key: string) => key } as unknown as Parameters<typeof createStrokeCanvasInput>[0])
  const t = performance.now()
  input.endRaster({ state, session, drag: { kind: 'draw', start, last, moved: true, path: [last], edit } })
  process.stdout.write(`endRaster (${edit.before.size} pixels): ${(performance.now()-t).toFixed(1)} ms\n`)
  expect(anchor.current === null).toBe(true)
  expect(useWorkspace.getState().sessions[0].lastPencilPoint).toEqual(last)
  useWorkspace.getState().undo(); expect(layer.pixels.some(Boolean)).toBe(false)
  useWorkspace.getState().redo(); expect(layer.pixels[((last.y * layer.width + last.x - layer.offsetX) * 4) + 3]).toBe(255)
})
