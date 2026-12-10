import { bench, describe } from 'vitest'
import type { CanvasDragState } from '@/core/canvas-input'
import { createDocument } from '@/core/document-model'
import { loadEditorPreferences } from '@/core/file-preferences'
import { beginPixelEdit } from '@/core/history'
import { sessionFromDocument } from '@/store/workspace-session'
import { processRasterStrokeMove } from './canvas-raster-stroke'

// Measure a single pointer move at two positions in the same repeating gesture.
// Each lap establishes four turns; setup and pointer-up are outside the timer.
describe('isometric raster stroke move after locked turns', () => {
  for (const laps of [1, 32]) {
    const document = createDocument('iso drag', 96, 96, 'rgba')
    const session = sessionFromDocument(document)
    session.tool = 'pencil'
    session.brushSize = 3
    session.view.isoViewEnabled = true
    const preferences = loadEditorPreferences()
    preferences.isoView = { ...preferences.isoView, snapToGrid: false }
    const start = { x: 24, y: 24 }
    const drag: CanvasDragState = { kind: 'draw', start, last: start, path: [{ ...start, size: 3 }],
      edit: beginPixelEdit(document.layers[0].id), isoAlignedStroke: 'pencil' }
    const geometry = { documentPointsAt: (x: number, y: number) => ({ local: { x, y }, repeated: { x, y }, offset: { x: 0, y: 0 } }) }
    const noop = () => {}
    const invalidation = { rect: noop, all: noop, requestDraw: noop, strokeSegment: noop }
    const move = (pointerSamples: { clientX: number; clientY: number }[]) => processRasterStrokeMove({
      session, drag, previousPoint: drag.last, preferences, pointerType: 'mouse', pointerSamples
    }, geometry, invalidation)
    const trace = []
    let x = start.x, y = start.y
    for (let lap = 0; lap < laps; lap++) for (const [dx, dy] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
      for (let step = 0; step < 32; step++) { x += dx; y += dy; trace.push({ clientX: x, clientY: y }) }
    }
    move(trace)
    let alternate = false
    bench(`after ${laps} laps (${drag.path!.length - 1} segments)`, () => {
      alternate = !alternate
      move([{ clientX: x, clientY: y - (alternate ? 1 : 2) }])
    }, { time: 400, iterations: 20 })
  }
})
