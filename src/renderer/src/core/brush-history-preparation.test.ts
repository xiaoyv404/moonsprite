import { afterEach, expect, it, vi } from 'vitest'
import { createDocument } from './document-model'
import { beginPixelEdit, commitPixelEdit, getCommittedPixelChanges, recordPixel, revertPixelEdit } from './history'
import { paintLine } from './tools-brush'
import { scheduleBrushPatch } from './brush-history-preparation'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it.each(['immediate', 'partial', 'ready', 'repaint', 'cancel'] as const)('preserves the final pixels and undo order with %s idle preparation', mode => {
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
  let run: IdleRequestCallback | undefined
  vi.stubGlobal('requestIdleCallback', (f: IdleRequestCallback) => { run = f; return 1 })
  vi.stubGlobal('cancelIdleCallback', () => { run = undefined })
  const doc = createDocument('idle history', 1000, 420, 'rgba'), layer = doc.layers[0]
  layer.offsetX = -1
  const edit = beginPixelEdit(layer.id), red = { r: 190, g: 17, b: 8, a: 255 }
  paintLine(doc,layer,edit,140,200,800,200,256,red,null,'square')
  scheduleBrushPatch(layer, edit, () => true)
  vi.advanceTimersByTime(32)
  const slice = (budget: number) => {
    const cb = run!; run = undefined
    cb({didTimeout:false,timeRemaining: () => budget-- > 0 ? 10 : 0})
  }
  if (mode === 'partial' || mode === 'cancel') slice(1)
  if (mode === 'ready' || mode === 'repaint') while (run) slice(50)
  if (mode === 'repaint') {
    // Revisit an existing point: edit size and dirty bounds stay the same.
    const index = 200 * layer.width + 300 - layer.offsetX
    expect(recordPixel(doc, layer, edit, index, 0xfffa1177)).toBe(true)
  }
  if (mode === 'cancel') {
    revertPixelEdit(doc,edit); expect(run).toBeUndefined(); expect(layer.pixels.some(Boolean)).toBe(false); return
  }
  const painted = layer.pixels.slice(), t = performance.now()
  const entry = commitPixelEdit(doc,edit,'stroke',true)!
  process.stdout.write(`brush history ${mode}: ${(performance.now()-t).toFixed(2)} ms\n`)
  expect(getCommittedPixelChanges(entry)?.regionPatches).toHaveLength(1)
  expect(run).toBeUndefined()
  entry.undo(); expect(layer.pixels.some(Boolean)).toBe(false)
  entry.redo(); expect(layer.pixels.every((v,i) => v === painted[i])).toBe(true)
})
