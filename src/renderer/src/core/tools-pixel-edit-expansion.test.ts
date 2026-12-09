import { describe, expect, it, vi } from 'vitest'
import { createDocument, getActiveLayer, readLayerColorAt } from './document'
import { beginPixelEdit, commitPixelEdit, revertPixelEdit } from './history'
import { expandLayerToRect } from './document-model'
import { paintBrush } from './tools-brush'
import { ensureLayerCoversEditRect } from './tools-pixel-edit'

const color = { r: 41, g: 121, b: 255, a: 128 }

describe('cropped layer stroke expansion', () => {
  it.each(['commit', 'cancel'])('keeps overlapping translucent stamps exact through left/top growth and %s', action => {
    const make = (cropped: boolean) => {
      const doc = createDocument('negative offset', 256, 256, 'rgba'), layer = getActiveLayer(doc)
      if (cropped) Object.assign(layer, { offsetX: -8, offsetY: 148, width: 176, height: 32, pixels: new Uint8ClampedArray(176 * 32 * 4) })
      return {doc,layer,edit:beginPixelEdit(layer.id)}
    }
    const a = make(true), b = make(false)
    // First stamp is inside. Then grow above and to the right and revisit it.
    for (const s of [a,b]) paintBrush(s.doc,s.layer,s.edit,150,163,21,color,'square')
    const oldEntries = vi.spyOn(a.edit.before, Symbol.iterator)
    for (const s of [a,b]) for (const [x,y] of [[178,132],[159,152],[150,163]]) paintBrush(s.doc,s.layer,s.edit,x,y,21,color,'square')
    expect(oldEntries).not.toHaveBeenCalled()
    oldEntries.mockRestore()
    const snapshot = (s: typeof a) => {
      const out = new Uint8ClampedArray(256*256*4)
      for (let y=0;y<256;y++) for (let x=0;x<256;x++) out[(y*256+x)*4+3]=readLayerColorAt(s.doc,s.layer,x,y).a
      return out
    }
    const painted = snapshot(b)
    expect(snapshot(a).every((v,i)=>v===painted[i])).toBe(true)
    if (action === 'cancel') revertPixelEdit(a.doc,a.edit)
    else {
      const entry = commitPixelEdit(a.doc,a.edit,'grow',true)!
      expandLayerToRect(a.layer,-32,-16,256,256)
      entry.undo(); expect(snapshot(a).some(Boolean)).toBe(false)
      entry.redo(); expect(snapshot(a).every((v,i)=>v===painted[i])).toBe(true)
      return
    }
    expect(snapshot(a).some(Boolean)).toBe(false)
  })
  for (const format of ['rgba', 'indexed'] as const) {
    it(`amortizes continuous ${format} painting without changing pixels or history`, () => {
      const document = createDocument('cropped stroke', 1024, 256, format)
      const paintColor = format === 'indexed' ? { ...color, a: 255 } : color
      const layer = getActiveLayer(document)
      layer.width = 32
      layer.height = 32
      layer.offsetX = 64
      layer.offsetY = 64
      layer.pixels = format === 'rgba' ? new Uint8ClampedArray(32 * 32 * 4) : new Uint32Array(32 * 32)
      const edit = beginPixelEdit(layer.id)
      let allocations = 0
      const start = performance.now()
      for (let x = 80; x < 480; x += 1) {
        const previous = layer.pixels
        paintBrush(document, layer, edit, x, 80, 17, paintColor, 'square')
        if (previous !== layer.pixels) allocations += 1
      }
      console.info(`cropped ${format}: ${allocations} allocations, ${(performance.now() - start).toFixed(1)}ms`)
      expect(allocations).toBeLessThanOrEqual(8)
      for (let x = 72; x < 488; x += 1) expect(readLayerColorAt(document, layer, x, 80)).toEqual(paintColor)
      const entry = commitPixelEdit(document, edit, 'stroke')!
      entry.undo()
      for (let x = 72; x < 488; x += 1) expect(readLayerColorAt(document, layer, x, 80).a).toBe(0)
      entry.redo()
      for (let x = 72; x < 488; x += 1) expect(readLayerColorAt(document, layer, x, 80)).toEqual(paintColor)
    })
  }

  it('keeps existing storage when only the optional padding crosses its edge', () => {
    const document = createDocument('edge', 512, 512, 'rgba')
    const layer = getActiveLayer(document)
    layer.width = 100
    layer.height = 100
    layer.offsetX = 100
    layer.offsetY = 100
    layer.pixels = new Uint8ClampedArray(100 * 100 * 4)
    const pixels = layer.pixels
    expect(ensureLayerCoversEditRect(document, layer, beginPixelEdit(layer.id), { x: 100, y: 100, width: 1, height: 1 })).toBe(true)
    expect(layer.pixels === pixels).toBe(true)
    expect(ensureLayerCoversEditRect(document, layer, beginPixelEdit(layer.id), { x: -100, y: -100, width: 1, height: 1 })).toBe(false)
    expect(layer.pixels === pixels).toBe(true)
  })
})
