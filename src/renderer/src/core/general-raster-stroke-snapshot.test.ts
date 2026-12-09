import { expect, it } from 'vitest'
import { createDocument } from './document-model'
import { sendGeneralRasterSnapshot, transferableStrokeImage } from './general-raster-stroke-snapshot'

it('streams contiguous transferable rows and selection without detaching editor storage', async () => {
  const doc = createDocument('snapshot', 321, 501, 'rgba'), layer = doc.layers[0]
  const source = new Uint32Array(layer.pixels.buffer)
  for (let i = 0; i < source.length; i++) source[i] = (i + 1) >>> 0
  const mask = new Uint8Array(300000).fill(1)
  const words = new Uint32Array(source.length), selection = new Uint8Array(mask.length)
  await sendGeneralRasterSnapshot(layer, mask, piece => {
    expect(piece.words.byteLength).toBeLessThanOrEqual(262144)
    const buffer = structuredClone(piece.words.buffer, { transfer: [piece.words.buffer as ArrayBuffer] })
    if (piece.type === 'pixels') words.set(new Uint32Array(buffer), piece.offset)
    else selection.set(new Uint8Array(buffer), piece.offset)
  }, new AbortController().signal, () => true)
  expect(Buffer.from(words.buffer).equals(Buffer.from(source.buffer))).toBe(true)
  expect(Buffer.from(selection).equals(Buffer.from(mask))).toBe(true)
})

it('transfers embedded brush buffers without detaching the asset used by the editor', async () => {
  const brush = { id: 'project-brush', name: 'pattern', width: 512, height: 512,
    coverage: new Uint8Array(512 * 512).fill(128), paintColors: new Uint32Array(512 * 512).fill(0xaa445566) }
  const image = await transferableStrokeImage(brush, new AbortController().signal, () => true)
  const received = structuredClone(image.brush, { transfer: image.transfers })
  expect(received.coverage.at(-1)).toBe(128)
  expect(received.paintColors?.at(-1)).toBe(0xaa445566)
  expect(brush.paintColors.byteLength).toBe(512 * 512 * 4)
})

it('stops a superseded snapshot after backpressure returns', async () => {
  const doc = createDocument('snapshot', 512, 512, 'rgba')
  let pieces = 0
  await expect(sendGeneralRasterSnapshot(doc.layers[0], undefined, async () => { pieces++ },
    new AbortController().signal, () => !pieces)).rejects.toMatchObject({ name: 'AbortError' })
  expect(pieces).toBe(1)
})
