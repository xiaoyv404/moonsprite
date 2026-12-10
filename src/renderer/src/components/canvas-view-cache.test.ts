import { afterEach, expect, it, vi } from 'vitest'
import { CanvasViewCache } from './canvas-view-cache'
import { CanvasCompositeBlitter } from './canvas-composite-cache-blitter'

afterEach(() => vi.unstubAllGlobals())

const fakeBlitter = () => ({ currentDevicePixelRatio: 1 }) as CanvasCompositeBlitter

it('retains opposite tile regions while bounding memory and releasing invalidated surfaces', () => {
  const canvases: { width: number; height: number }[] = []
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(public width: number, public height: number) { canvases.push(this) }
    getContext() { return { setTransform: vi.fn(), clearRect: vi.fn(), imageSmoothingEnabled: false } }
  })
  const blitter = new CanvasCompositeBlitter()
  const build = vi.spyOn(blitter, 'drawAlignedPixelRegion').mockImplementation(() => {})
  const context = { drawImage: vi.fn() } as unknown as CanvasRenderingContext2D
  const source = { width: 3000, height: 3000 } as unknown as OffscreenCanvas
  const cache = new CanvasViewCache()
  const view = (x: number, y: number, width: number, height: number) => ({ x, y, width, height, documentX: x, documentY: y })
  for (const x of [0, 700, 0, 700]) expect(cache.draw(context, source, blitter, 4.5, 0, 0, view(x, 0, 100, 100), [])).toBe(true)
  expect(build).toHaveBeenCalledTimes(2)
  for (let index = 0; index < 15; index++) {
    cache.draw(context, source, blitter, 4.5, 0, 0, view(index * 150, 500, 400, 400), [])
    expect(canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0)).toBeLessThanOrEqual(32 * 1024 * 1024)
  }
  cache.clear()
  expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true)
})

const minified = () => {
  const cacheDraws: { source: unknown; args: number[] }[] = []
  const presents: number[] = []
  const createCanvas = (width: number, height: number) => ({
    width, height,
    getContext: () => ({
      imageSmoothingEnabled: true,
      clearRect: () => {},
      drawImage: (source: unknown, ...args: number[]) => { cacheDraws.push({ source, args }) }
    })
  }) as unknown as OffscreenCanvas
  const context = { drawImage: (...args: unknown[]) => { presents.push(...(args.slice(1) as number[])) } } as never
  const source = { width: 6400, height: 6400 } as unknown as OffscreenCanvas
  const rect = { x: 0, y: 0, width: 6400, height: 6400, documentX: 0, documentY: 0 }
  return { cache: new CanvasViewCache(createCanvas), context, source, rect, cacheDraws, presents }
}

it('builds a zoomed-out view once and presents it without resampling the document', () => {
  const h = minified()
  expect(h.cache.draw(h.context, h.source, fakeBlitter(), 0.25, 10, 20, h.rect, [])).toBe(true)
  expect(h.cacheDraws).toHaveLength(1)
  expect(h.cacheDraws[0].args).toEqual([0, 0, 6400, 6400, 0, 0, 1600, 1600])
  expect(h.presents).toEqual([0, 0, 1600, 1600, 10, 20, 1600, 1600])
})

it('refreshes only the edited rectangle while the view keeps its geometry', () => {
  const h = minified()
  h.cache.draw(h.context, h.source, fakeBlitter(), 0.25, 10, 20, h.rect, [])
  h.cache.draw(h.context, h.source, fakeBlitter(), 0.25, 10, 20, h.rect, [{ x: 3200, y: 3200, width: 64, height: 64 }])
  expect(h.cacheDraws).toHaveLength(2)
  const patch = h.cacheDraws[1].args
  expect(patch[2]).toBe(72)
  expect(patch[6]).toBe(18)
  expect(h.presents).toHaveLength(16)
})

it('reads the whole source again when the caller cannot describe the change', () => {
  const h = minified()
  h.cache.draw(h.context, h.source, fakeBlitter(), 0.25, 0, 0, h.rect, [])
  h.cache.draw(h.context, h.source, fakeBlitter(), 0.25, 0, 0, h.rect, null)
  expect(h.cacheDraws).toHaveLength(2)
  expect(h.cacheDraws[1].args[2]).toBe(6400)
})

it('rebuilds when the zoom changes and declines views past the cache budget', () => {
  const h = minified()
  h.cache.draw(h.context, h.source, fakeBlitter(), 0.25, 0, 0, h.rect, [])
  h.cache.draw(h.context, h.source, fakeBlitter(), 0.4, 0, 0, h.rect, [])
  expect(h.cacheDraws).toHaveLength(2)
  expect(h.cacheDraws[1].args[6]).toBe(2560)
  expect(h.cache.draw(h.context, h.source, fakeBlitter(), 0.999, 0, 0, h.rect, [])).toBe(false)
})
