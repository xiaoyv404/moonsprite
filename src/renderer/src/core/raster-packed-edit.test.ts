import { expect, it } from 'vitest'
import { createLayer, getRasterContentRevision } from './document-model'
import { installRuntimeRaster, surfacePixelsMaterialized } from './runtime-raster'
import { withPackedRasterEdit, type PackedRasterEdit } from './raster-packed-edit'

it('keeps sparse reads lazy, then binds once to the materialized storage for changed rows', () => {
  const layer = createLayer('test', 4, 2, 'indexed')
  installRuntimeRaster(layer, { kind: 'sparse-tiles-v1', width: 4, height: 2, format: 'indexed', tileSize: 2,
    data: new Uint8Array([7,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]), tileOffsets: new Int32Array([1,0]) })
  withPackedRasterEdit(layer, r => { expect(r.read(0)).toBe(7); expect(r.read(2)).toBe(0) })
  expect(surfacePixelsMaterialized(layer)).toBe(false)
  withPackedRasterEdit(layer, r => {
    r.fillRow(2, 4, 0xff00aa99); r.write(6, 9)
    expect(r.read(3)).toBe(0xff00aa99); expect(r.read(4)).toBe(0)
  })
  expect(getRasterContentRevision(layer.pixels)).toBe(1)
  expect(layer.pixels[6]).toBe(9)
})

it('preserves transparent RGB and the edges of an unaligned view; invalidates escaped operations even on throw', () => {
  const layer = createLayer('test', 2, 2, 'rgba')
  if (layer.format !== 'rgba') throw new Error('RGBA fixture required')
  const backing = new Uint8ClampedArray(18).fill(11)
  layer.pixels = backing.subarray(1,17)
  let retained!: PackedRasterEdit
  expect(() => withPackedRasterEdit(layer, r => {
    retained = r; r.fillRow(0, 3, 0x00112233); r.write(3, 0x88776655)
    expect(r.read(1)).toBe(0x00112233); throw new Error('tool failed')
  })).toThrow('tool failed')
  expect([...backing]).toEqual([11,51,34,17,0,51,34,17,0,11,11,11,11,85,102,119,136,11])
  expect(() => retained.write(0, 0)).toThrow('ended')
})
