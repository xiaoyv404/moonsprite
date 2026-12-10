import { expect, it } from 'vitest'
import { CanvasMinifiedViewCache, type MinifiedViewSpec } from './canvas-minified-view-cache'

interface Draw { source: unknown; args: number[] }
const harness = () => {
  const cacheDraws: Draw[] = []
  const presents: number[] = []
  const canvas = (width: number, height: number) => ({
    width, height,
    getContext: () => ({
      imageSmoothingEnabled: true,
      clearRect: () => {},
      drawImage: (source: unknown, ...args: number[]) => { cacheDraws.push({ source, args }) }
    })
  }) as unknown as OffscreenCanvas
  const context = { drawImage: (...args: unknown[]) => { presents.push(...(args.slice(1) as number[])) } } as never
  const source = { width: 6400, height: 6400 } as unknown as CanvasImageSource
  const spec: MinifiedViewSpec = { key: 'doc:frame', zoom: 0.25, scaleX: 1, scaleY: 1, originX: 10, originY: 20,
    sourceX: 0, sourceY: 0, sourceWidth: 6400, sourceHeight: 6400 }
  return { cache: new CanvasMinifiedViewCache(canvas), context, source, spec, cacheDraws, presents }
}

it('builds the view once at device resolution and presents it without resampling the document', () => {
  const h = harness()
  expect(h.cache.draw(h.context, h.source, h.spec, [])).toBe(true)
  expect(h.cacheDraws).toHaveLength(1)
  expect(h.cacheDraws[0].args).toEqual([0, 0, 6400, 6400, 0, 0, 1600, 1600])
  expect(h.presents).toEqual([0, 0, 1600, 1600, 10, 20, 1600, 1600])
})

it('refreshes only the edited rectangle while the view keeps its geometry', () => {
  const h = harness()
  h.cache.draw(h.context, h.source, h.spec, [])
  h.cache.draw(h.context, h.source, h.spec, [{ x: 3200, y: 3200, width: 64, height: 64 }])
  expect(h.cacheDraws).toHaveLength(2)
  const patch = h.cacheDraws[1].args
  expect(patch[2]).toBeLessThan(200)
  expect(patch[2]).toBe(72)
  expect(patch[6]).toBe(18)
  expect(h.presents).toHaveLength(16)
})

it('reads the whole source again when the caller cannot describe the change', () => {
  const h = harness()
  h.cache.draw(h.context, h.source, h.spec, [])
  h.cache.draw(h.context, h.source, h.spec, null)
  expect(h.cacheDraws).toHaveLength(2)
  expect(h.cacheDraws[1].args[2]).toBe(6400)
})

it('rebuilds when the view moves, zooms or switches document', () => {
  const h = harness()
  h.cache.draw(h.context, h.source, h.spec, [])
  h.cache.draw(h.context, h.source, { ...h.spec, originX: 40 }, [])
  h.cache.draw(h.context, h.source, { ...h.spec, key: 'other' }, [])
  h.cache.draw(h.context, h.source, { ...h.spec, zoom: 0.4 }, [])
  expect(h.cacheDraws).toHaveLength(4)
  expect(h.cacheDraws[3].args[6]).toBe(2560)
})

it('declines magnification and views that would not fit the cache', () => {
  const h = harness()
  expect(h.cache.draw(h.context, h.source, { ...h.spec, zoom: 1 }, [])).toBe(false)
  expect(h.cache.draw(h.context, h.source, { ...h.spec, zoom: 0.25 }, [])).toBe(true)
  // 6393 x 6393 device pixels is past the cache budget, so the caller blits instead.
  expect(h.cache.draw(h.context, h.source, { ...h.spec, zoom: 0.999 }, [])).toBe(false)
  expect(h.presents).toHaveLength(8)
})
