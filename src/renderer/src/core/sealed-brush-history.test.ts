import { afterEach, expect, it, vi } from 'vitest'
import { createDocument, expandLayerToRect, layerIndexAt } from './document-model'
import { beginPixelEdit, commitPixelEdit, HistoryStack } from './history'
import { prepareBrushEditIndex } from './tools-pixel-edit'
import { compactBrushPage, type BrushPagePair } from './brush-history-pages'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it.each([false,true])('replays sealed, mixed and final pages after storage growth (worker error: %s)', fail => {
  vi.useFakeTimers()
  let respond: (() => void) | undefined
  const batches: number[] = []
  class ControlledWorker {
    onmessage!: (e: {data: ReturnType<typeof compactBrushPage>[]}) => void
    onerror!: () => void
    terminate() { respond = undefined }
    postMessage(pages: BrushPagePair[]) {
      batches.push(pages.length)
      const data = pages.map(compactBrushPage)
      respond = () => { respond = undefined; this.onmessage({data}) }
      if (fail && batches.length === 2) respond = () => this.onerror()
    }
  }
  vi.stubGlobal('Worker',ControlledWorker)
  const doc = createDocument('sealed', 512, 384,'rgba'), layer = doc.layers[0], stack = new HistoryStack()
  layer.offsetX = 8
  const size = 256*256, col = 0xff121314, before = 0xff010203
  const edit = beginPixelEdit(layer.id); prepareBrushEditIndex(doc,layer,edit)
  const words = new Uint32Array(layer.pixels.buffer)
  for (let i=0;i<size;i++) { words[i]=col; edit.before.set(i,before); edit.after.set(i,col) }
  edit.dirtyRect={x:8,y:0,width:512,height:128}
  const entry=commitPixelEdit(doc,edit,'one')!
  stack.push(entry); expect(batches).toHaveLength(0)
  // Other holders can still write the live Maps; neither action may alias history.
  edit.before.set(0,123); edit.after.delete(1); edit.after.clear()
  expandLayerToRect(layer,-9,-7,525,390)
  const second=beginPixelEdit(layer.id), index=layerIndexAt(layer,8,0)!
  second.before.set(index,col); second.after.set(index,42)
  new Uint32Array(layer.pixels.buffer)[index]=42
  stack.push(commitPixelEdit(doc,second,'two')!); stack.undo()
  const verify = () => {
    for(const side of ['undo','redo'] as const) {
      stack[side](); const now=new Uint32Array(layer.pixels.buffer), expected=side==='undo'?before:col
      let mismatches=0
      for(let i=0;i<size;i++) if(now[layerIndexAt(layer,i%512+8,Math.floor(i/512))!]!==expected) mismatches++
      expect(mismatches).toBe(0)
    }
  }
  verify(); vi.advanceTimersByTime(0); expect(batches[0]).toBe(32)
  respond!(); verify(); while(respond) respond(); verify()
  stack.redo(); expect(new Uint32Array(layer.pixels.buffer)[index]).toBe(42)
})
