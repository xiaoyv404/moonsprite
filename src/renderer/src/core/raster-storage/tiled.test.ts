import { expect, it } from 'vitest'
import { TiledRaster, type TileMutation } from './tiled'

it('publishes independent versions, copies only touched tiles, preserves nonzero transparent RGB and deletes empty edge tiles', () => {
  const empty = TiledRaster.empty(65, 65, 'rgba')
  const first = empty.edit(m => { m.fillRow(62,64,3,0x00010203); m.write(64,64,0x123) })
  expect(first.draftBytes).toBe((64+1)*4)
  expect(first.draftTiles).toBe(2)
  const old = first.storage
  const next = old.edit(m => m.write(64,64,0)).storage
  expect(next.read(64,64)).toBe(0); expect(old.read(64,64)).toBe(0x123); expect(empty.read(62,64)).toBe(0)
  expect([...next.tiles()]).toEqual([[...old.tiles()][0]])
  next.copyTile([...next.tiles()][0].index)!.fill(0)
  expect(next.read(62,64)).toBe(0x00010203)
  expect(old.edit(m => { m.write(64,64,1); m.write(64,64,0x123) }).storage).toBe(old)
})

it('discards failed mutations and invalidates their writers', () => {
  const base = TiledRaster.empty(128, 100, 'indexed'); let held!: TileMutation
  expect(() => base.edit(m => { held = m; m.write(0,0,42); m.fillRow(127,0,2,1) })).toThrow('outside row')
  expect(() => held.write(0,0,3)).toThrow('closed'); expect(base.read(0,0)).toBe(0)
})

it('matches a seeded dense reference across mixed versions and page boundaries', () => {
  const width = 129, height = 64 * 90
  let raster = TiledRaster.empty(width,height,'indexed'), seed = 23
  const words = new Uint32Array(width * height), rand = () => (seed = (Math.imul(seed,1664525)+1013904223) >>> 0)
  for (let batch = 0; batch < 25; batch++) {
    const baseline = raster
    raster = raster.edit(m => { for (let j=0; j<18; j++) {
      const y=rand()%height, x=rand()%width, n=1+rand()%(width-x), value=rand()
      expect(m.read(x,y)).toBe(words[y*width+x]); m.fillRow(x,y,n,value); words.fill(value,y*width+x,y*width+x+n)
    } }).storage
    expect(baseline).not.toBe(raster)
  }
  let mismatch = -1
  for (let i=0; i<words.length; i++) if (raster.read(i%width, Math.floor(i/width))!==words[i]) { mismatch=i; break }
  expect(mismatch).toBe(-1)
})
