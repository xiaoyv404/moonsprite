import { expect, it } from 'vitest'
import { createDocument, setLayerStorageOrigin } from './document-model'
import { beginPixelEdit, commitPixelEdit, getCommittedPixelChanges } from './history'
import { prepareBrushEditIndex } from './tools-pixel-edit'

it.each([false,true])('commits a sparse diagonal with holes and unchanged samples (persistent delta: %s)', persistent => {
  const w = 5084, h = 2407, doc = createDocument('long diagonal', w+1, h,'rgba'), layer = doc.layers[0]
  Object.assign(layer,{width:w,offsetX:-1,pixels:new Uint8ClampedArray(w*h*4)})
  setLayerStorageOrigin(layer,{x:-23,y:4})
  const pixels = new Uint32Array(layer.pixels.buffer), edit = beginPixelEdit(layer.id)
  prepareBrushEditIndex(doc,layer,edit)
  const rowStart = (y: number) => y*w + Math.floor(y*(w-340)/(h-1))
  for (let y=0;y<h;y++) {
    const start = rowStart(y)
    for (let x=0;x<340;x++) {
      const i=start+x, before=x%13===0 ? 0xff421234 : 0, after=x<70 ? (0xffabc000+x)>>>0 : 0xff987654
      if (x===80) { pixels[i]=0xff556677; continue }
      edit.before.set(i,before); edit.after.set(i,x===94 ? before : after); pixels[i]=edit.after.get(i)!
    }
  }
  edit.dirtyRect={x:-1,y:0,width:w,height:h}
  const t=performance.now(), entry=commitPixelEdit(doc,edit,'diagonal',persistent)!
  process.stdout.write(`sparse commit (persistent=${persistent}): ${edit.before.size} samples, ${(performance.now()-t).toFixed(1)} ms, ${entry.bytes} history bytes\n`)
  expect(getCommittedPixelChanges(entry)?.regionPatches.length).toBe(persistent ? 0 : undefined)
  for (const redo of [false,true]) {
    if (redo) entry.redo(); else entry.undo()
    let mismatches=0
    for(let y=0;y<h;y++) for(let x=0,start=rowStart(y);x<340;x++) {
      const before=x%13===0 ? 0xff421234 : 0, value=x===80 ? 0xff556677 : !redo || x===94 ? before : x<70 ? (0xffabc000+x)>>>0 : 0xff987654
      if(pixels[start+x]!==value) mismatches++
    }
    expect(mismatches).toBe(0)
  }
})
