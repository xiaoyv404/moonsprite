import { afterEach, expect, it, vi } from 'vitest'
import type { CanvasDragState } from '@/core/canvas-input'
import { revertCancelledCanvasDragPixelChanges } from '@/core/canvas-input-preview'
import { createDocument } from '@/core/document-model'
import { loadEditorPreferences } from '@/core/file-preferences'
import { beginPixelEdit } from '@/core/history'
import { patchBrushDynamicsMapping } from '@/core/pressure'
import { paintLine } from '@/core/tools-brush'
import { useWorkspace } from '@/store/workspace'
import { createStrokeCanvasInput } from './canvas-input-stroke'
import { processRasterStrokeMove } from './canvas-raster-stroke'

vi.mock('@/platform/usage-statistics', async (original) => ({ ...await original<typeof import('@/platform/usage-statistics')>(), recordUsageDrawingActivity: vi.fn() }))
afterEach(() => useWorkspace.setState({ sessions: [], activeId: null }))

it.each(['pencil', 'eraser'] as const)('matches full replay at every pressure-sensitive %s move, cancel and commit', tool => {
  const document = createDocument('iso pressure', 96, 96, 'rgba'), layer = document.layers[0]
  const reference = createDocument('full replay', 96, 96, 'rgba'), expected = reference.layers[0]
  layer.pixels.fill(172)
  const before = layer.pixels.slice(), visible = before.slice()
  useWorkspace.getState().addSession(document)
  const session = useWorkspace.getState().sessions[0]
  session.tool = tool
  session.view.isoViewEnabled = true
  session.brushSize = 9
  session.brushOpacity = 83
  session.brushShape = 'round'
  session.inkMode = 'simple'
  for (const effect of ['size', 'strength'] as const) session.brushDynamics = patchBrushDynamicsMapping(session.brushDynamics, effect, {
    sensor: 'pressure', outputMin: 10, outputMax: 100, inputMin: 0, inputMax: 100, curve: 'linear'
  })
  const preferences = loadEditorPreferences()
  preferences.isoView = { ...preferences.isoView, snapToGrid: false }
  const start = { x: 20, y: 20 }, color = { r: 34, g: 87, b: 191, a: tool === 'pencil' ? 255 : 0 }
  const drag: CanvasDragState = { kind: 'draw', start, last: start, color, isoAlignedStroke: tool,
    path: [{ ...start, size: 2, opacityScale: 0.3, color }], edit: beginPixelEdit(layer.id) }
  let samples = 0
  for (const [dx, dy] of [[2, 1], [0, 2], [-2, -1], [0, -2], [2, 1]]) {
    let x = drag.isoAlignedRawEndpoint?.x ?? start.x, y = drag.isoAlignedRawEndpoint?.y ?? start.y
    for (let batch = 0; batch < 4; batch++) {
      const rect = vi.fn(), all = vi.fn()
      const pointerSamples = Array.from({ length: 3 }, () => {
        x += dx; y += dy; samples++
        return { clientX: x, clientY: y, pressure: (samples % 7) / 6, pressureAvailable: true, timeStamp: samples * 10 }
      })
      processRasterStrokeMove({ session, drag, previousPoint: drag.last, preferences, pointerType: 'pen', pointerSamples },
        { documentPointsAt: (x, y) => ({ local: { x, y }, repeated: { x, y }, offset: { x: 0, y: 0 } }) },
        { rect, all, strokeSegment: vi.fn(), requestDraw: vi.fn() })
      expected.pixels.set(before)
      const edit = beginPixelEdit(expected.id), path = drag.path!
      for (let i = 1; i < path.length; i++) {
        const a = path[i - 1], b = path[i]
        paintLine(reference, expected, edit, a.x, a.y, b.x, b.y, 9, color, null, 'round', 'solid', 1, null,
          undefined, 0, 'paint', undefined, 'balanced', undefined, undefined, undefined,
          { fromSize: a.size, toSize: b.size, fromOpacityScale: a.opacityScale, toOpacityScale: b.opacityScale })
      }
      expect(all).not.toHaveBeenCalled()
      for (const [r] of rect.mock.calls) for (let row = r.y; row < r.y + r.height; row++) {
        const from = (row * 96 + r.x) * 4
        visible.set(layer.pixels.subarray(from, from + r.width * 4), from)
      }
      expect(layer.pixels.every((v, i) => v === expected.pixels[i]), 'pixels match complete balanced replay').toBe(true)
      expect(visible.every((v, i) => v === expected.pixels[i]), 'dirty rectangles include erased and newly painted pixels').toBe(true)
    }
  }
  expect(drag.isoStableSegmentCount).toBeGreaterThanOrEqual(2)
  expect(new Set(drag.path!.map(p => p.size)).size).toBeGreaterThan(1)
  expect(new Set(drag.path!.map(p => p.opacityScale)).size).toBeGreaterThan(1)
  if (tool === 'eraser') {
    expect(revertCancelledCanvasDragPixelChanges(document, drag)).toBe(true)
    expect(layer.pixels.every((v, i) => v === before[i])).toBe(true)
  } else {
    const input = createStrokeCanvasInput({ compositeCacheRef: { current: { retainLivePreview() {} } }, lineAnchorHistoryRef: { current: null },
      t: (key: string) => key } as unknown as Parameters<typeof createStrokeCanvasInput>[0])
    input.endRaster({ state: useWorkspace.getState(), session, drag })
    useWorkspace.getState().undo()
    expect(layer.pixels.every((v, i) => v === before[i])).toBe(true)
    useWorkspace.getState().redo()
    expect(layer.pixels.every((v, i) => v === expected.pixels[i])).toBe(true)
  }
})
