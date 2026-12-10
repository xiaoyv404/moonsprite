import { describe, expect, it } from 'vitest'
import { commitPixelEdit, revertPixelEdit } from './history'
import { cacheRasterContentBounds, cachedRasterContentBounds, createDocument, createLayerMask, createSparseLayer, getActiveLayer, readLayerColorAt, writeLayerColor } from './document'
import { applyGradient, constrainGradientEndpoint, createGradientColorSampler, gradientAmountAt, gradientColorAt, gradientColorForAmount, gradientRegionSelection, GRADIENT_DITHER_PRESETS, interpolateRgbaColor, resolveRadialGradientGeometry } from './gradient'
import { ditherStageCount } from './gradient-color'
import { packColor } from './raster'

const red = { r: 255, g: 0, b: 0, a: 255 }
const blue = { r: 0, g: 0, b: 255, a: 255 }
const green = { r: 0, g: 255, b: 0, a: 255 }
const expectPackedPixels = (actual: Uint32Array, expected: Uint32Array): void => {
  expect(actual.length).toBe(expected.length)
  expect(actual.findIndex((value, index) => value !== expected[index])).toBe(-1)
}

describe('gradient tool core', () => {
  it.each([
    [{ x: 127.5, y: 0.25 }, { x: -3.25, y: 116.75 }],
    [{ x: 0, y: 0 }, { x: 128, y: 0 }],
    [{ x: 63, y: 96 }, { x: 63, y: 0 }],
    [{ x: 63, y: 31 }, { x: 63, y: 31 }]
  ])('matches the pixel sampler for clipped masks from %j to %j', (start, end) => {
    const document = createDocument('masked ramp', 129, 123, 'rgba'), layer = getActiveLayer(document)
    const words = new Uint32Array(layer.pixels.buffer)
    words.fill(0x00112233) // Undo must restore hidden RGB as well as alpha.
    words[0] = packColor(green)
    cacheRasterContentBounds(layer, document.palette, { x: 0, y: 0, width: 1, height: 1 })
    const before = words.slice(), expected = words.slice()
    const selection = { x: 2, y: 4, width: 116, height: 113, mask: new Uint8Array(116 * 113).fill(1) }
    const region = { x: 5, y: 2, width: 112, height: 111, mask: new Uint8Array(112 * 111).fill(1) }
    const from = { r: 1, g: 254, b: 47, a: 255 }, to = { r: 249, g: 2, b: 172, a: 255 }
    const sample = createGradientColorSampler(from, to, start, end)
    let count = 0
    for (let y = 4; y < 113; y++) for (let x = 5; x < 117; x++) {
      if ((x + y) % 5 === 0) selection.mask[(y - 4) * 116 + x - 2] = 0
      else if ((x + y) % 7 === 0) region.mask[(y - 2) * 112 + x - 5] = 0
      else { expected[y * 129 + x] = packColor(sample(x, y)); count++ }
    }
    const edit = applyGradient(document, layer, start, end, from, to, selection, 'none', region)!
    expect(edit.denseRegion?.count).toBe(count)
    expect(cachedRasterContentBounds(layer)).toEqual({ x: 0, y: 0, width: 117, height: 113 })
    expectPackedPixels(words, expected)
    const entry = commitPixelEdit(document, edit, 'gradient')!
    entry.undo()
    expectPackedPixels(words, before)
    entry.redo()
    expectPackedPixels(words, expected)
  })

  it('keeps a sparse masked intersection in compact point history and expands only to its pixels', () => {
    const document = createDocument('sparse gradient mask', 512, 512, 'rgba')
    const layer = createSparseLayer('target', 'rgba')
    document.layers.push(layer)
    const selection = { x: 0, y: 0, width: 512, height: 512, mask: new Uint8Array(512 * 512).fill(1) }
    const region = { ...selection, mask: new Uint8Array(selection.mask.length) }
    selection.mask[0] = 0
    for (const index of [0, 330 * 512 + 200, 332 * 512 + 206]) region.mask[index] = 1
    const edit = applyGradient(document, layer, { x: 0, y: 0 }, { x: 4, y: 0 }, red, blue, selection, 'none', region)!
    expect(edit.points?.count).toBe(2)
    expect(edit.before.size).toBe(0)
    expect(edit.dirtyRect).toEqual({ x: 200, y: 330, width: 7, height: 3 })
    expect([layer.width, layer.height]).toEqual([7, 3])
    const painted = new Uint32Array(layer.pixels.buffer).slice()
    const entry = commitPixelEdit(document, edit, 'sparse gradient')!
    entry.undo()
    expect(layer.pixels.every(v => v === 0)).toBe(true)
    entry.redo()
    expectPackedPixels(new Uint32Array(layer.pixels.buffer), painted)
  })

  it.each(['rgb565', 'grayscale', 'indexed', 'mask', 'alpha', 'rotated'] as const)('preserves scalar pixel semantics on a dense %s target', mode => {
    const document = createDocument('dense guards', 65, 65, mode === 'indexed' || mode === 'grayscale' ? mode : 'rgba')
    if (mode === 'rgb565') document.pixelFormat = 'rgb565'
    if (mode === 'mask') {
      const owner = document.layers[0].id, animation = document.animation!
      animation.layerMasks = [{ layerId: owner, frameId: animation.activeFrameId, mask: createLayerMask(owner, 65, 65) }]
    }
    const reference = structuredClone(document)
    const layer = document.animation?.layerMasks?.[0]?.mask ?? document.layers[0]
    const refLayer = reference.animation?.layerMasks?.[0]?.mask ?? reference.layers[0]
    const from = { ...red, a: mode === 'alpha' ? 64 : 255 }, to = { r: 41, g: 121, b: 255, a: 255 }
    const start = { x: 1.5, y: 2 }, end = { x: 64, y: 51.75 }
    const type = mode === 'rotated' ? 'radial' : 'linear'
    const dither = mode === 'mask' ? 'diagonal' : 'none'
    const opts = { angle: 37 }
    const sample = createGradientColorSampler(from, to, start, end, dither, type, opts)
    for (let y = 0; y < 65; y++) for (let x = 0; x < 65; x++) writeLayerColor(reference, refLayer, y * 65 + x, sample(x, y))
    applyGradient(document, layer, start, end, from, to, null, dither, undefined, type, opts)
    expect(layer.pixels.findIndex((value, i) => value !== refLayer.pixels[i])).toBe(-1)
  })

  it.each(['bayer-2', 'bayer-8', 'diagonal'] as const)('preserves shifted, multicolor dense layers and selection holes through %s undo/redo', (dither) => {
    const document = createDocument('dense dither history', 536, 536, 'rgba')
    const layer = getActiveLayer(document)
    layer.offsetX = -4; layer.offsetY = -3
    const words = new Uint32Array(layer.pixels.buffer)
    for (let index = 0; index < words.length; index++) words[index] = 0xff000000 | ((index % 6) * 0x223344)
    words[13 * layer.width + 12] = packColor(red)
    const before = words.slice(), expected = words.slice()
    const mask = new Uint8Array(512 * 512).fill(1)
    // Selected-but-unchanged and unselected islands must retain their data.
    for (let y = 20; y < 80; y++) mask.fill(0, y * 512 + 10, y * 512 + 90)
    const selection = { x: 8, y: 10, width: 512, height: 512, mask }
    const stops = [{ position: 0, color: red }, { position: 0.5, color: green }, { position: 1, color: blue }]
    const start = { x: 8, y: 10 }, end = { x: 519, y: 521 }
    const sample = createGradientColorSampler(red, blue, start, end, dither, 'linear', {}, stops)
    for (let y = 10; y < 522; y++) for (let x = 8; x < 520; x++) {
      if (mask[(y - 10) * 512 + x - 8]) expected[(y + 3) * layer.width + x + 4] = packColor(sample(x, y))
    }
    const edit = applyGradient(document, layer, start, end, red, blue, selection, dither, undefined, 'linear', {}, stops)!
    expectPackedPixels(new Uint32Array(layer.pixels.buffer), expected)
    const history = commitPixelEdit(document, edit, 'dither gradient')!
    for (let repeat = 0; repeat < 2; repeat++) {
      history.undo()
      expectPackedPixels(new Uint32Array(layer.pixels.buffer), before)
      history.redo()
      expectPackedPixels(new Uint32Array(layer.pixels.buffer), expected)
    }
  })

  it('retains exact pixels and complete undo for blank dense dither commits', () => {
    const document = createDocument('blank dense dither', 512, 512, 'rgba')
    const layer = getActiveLayer(document)
    const sample = createGradientColorSampler(red, blue, { x: 511, y: 0 }, { x: 0, y: 511 }, 'bayer-2')
    const expected = new Uint32Array(512 * 512)
    for (let y = 0; y < 512; y++) for (let x = 0; x < 512; x++) expected[y * 512 + x] = packColor(sample(x, y))
    const edit = applyGradient(document, layer, { x: 511, y: 0 }, { x: 0, y: 511 }, red, blue, null, 'bayer-2')!
    expectPackedPixels(new Uint32Array(layer.pixels.buffer), expected)
    const history = commitPixelEdit(document, edit, 'dither gradient')!
    history.undo()
    expect(layer.pixels.every(value => value === 0)).toBe(true)
    history.redo()
    expectPackedPixels(new Uint32Array(layer.pixels.buffer), expected)
  })
  it('preserves selected dense pixels that already equal the gradient across undo and redo', () => {
    const document = createDocument('unchanged dense pixels', 512, 512, 'rgba')
    const layer = getActiveLayer(document)
    // This red pixel is selected but unchanged at the red endpoint. Dense
    // rectangle history must retain it while restoring the surrounding pixels.
    writeLayerColor(document, layer, 256 * 512, red)
    const edit = applyGradient(document, layer, { x: 0, y: 0 }, { x: 511, y: 0 }, red, blue)!
    const history = commitPixelEdit(document, edit, 'gradient')!
    history.undo()
    expect(readLayerColorAt(document, layer, 0, 256)).toEqual(red)
    expect(readLayerColorAt(document, layer, 1, 256).a).toBe(0)
    history.redo()
    expect(readLayerColorAt(document, layer, 0, 256)).toEqual(red)
    expect(readLayerColorAt(document, layer, 511, 256)).toEqual(blue)
  })

  it('snaps constrained endpoints to sixteen directions while preserving distance', () => {
    expect(constrainGradientEndpoint({ x: 2, y: 3 }, { x: 12, y: 3 })).toEqual({ x: 12, y: 3 })
    expect(constrainGradientEndpoint({ x: 2, y: 3 }, { x: 2, y: 13 })).toEqual({ x: 2, y: 13 })
    expect(constrainGradientEndpoint({ x: 0, y: 0 }, { x: 10, y: 10 })).toEqual({ x: 10, y: 10 })

    const snapped = constrainGradientEndpoint({ x: 0, y: 0 }, { x: 10, y: 3 })
    const angle = Math.atan2(snapped.y, snapped.x)
    const directionStep = Math.PI / 8
    expect(Math.abs(angle / directionStep - Math.round(angle / directionStep))).toBeLessThan(0.000001)
    expect(Math.hypot(snapped.x, snapped.y)).toBeGreaterThan(0)
  })



  it('resolves radial gradients from independently sized ellipse bounds', () => {
    const start = { x: 0, y: 0 }
    const end = { x: 8, y: 4 }
    expect(gradientAmountAt(4, 2, start, end, 'radial')).toBe(0)
    expect(gradientAmountAt(8, 2, start, end, 'radial')).toBe(1)
    expect(gradientAmountAt(4, 4, start, end, 'radial')).toBe(1)
    expect(gradientAmountAt(6, 3, start, end, 'radial')).toBeCloseTo(Math.SQRT1_2)
    expect(gradientAmountAt(0, 0, start, end, 'radial')).toBe(1)
    expect(gradientColorAt(red, blue, 4, 2, start, end, 'none', 'radial')).toEqual(red)
    expect(gradientColorAt(red, blue, 6, 2, start, end, 'none', 'radial')).toEqual({ r: 128, g: 0, b: 128, a: 255 })
    expect(createGradientColorSampler(red, blue, start, end, 'none', 'radial')(4, 4)).toEqual(blue)
  })

  it('rotates radial gradient ellipse axes around its center', () => {
    const start = { x: 0, y: 0 }
    const end = { x: 8, y: 4 }
    expect(gradientAmountAt(4, 4, start, end, 'radial', { angle: 90 })).toBe(0.5)
    expect(gradientAmountAt(4, 6, start, end, 'radial', { angle: 90 })).toBe(1)
    expect(gradientAmountAt(4, 6, start, end, 'radial', { angle: 90, radialGeometry: { center: { x: 4, y: 2 }, radiusX: 4, radiusY: 2 } })).toBe(1)
  })

  it('interpolates any number of freeform gradient stops', () => {
    const stops = [
      { position: 1, color: blue },
      { position: 0.5, color: green },
      { position: 0, color: red }
    ]
    const sample = createGradientColorSampler(red, blue, { x: 0, y: 0 }, { x: 4, y: 0 }, 'none', 'linear', {}, stops)
    expect(sample(0, 0)).toEqual(red)
    expect(sample(1, 0)).toEqual({ r: 128, g: 128, b: 0, a: 255 })
    expect(sample(2, 0)).toEqual(green)
    expect(sample(3, 0)).toEqual({ r: 0, g: 128, b: 128, a: 255 })
    expect(sample(4, 0)).toEqual(blue)
  })

  it('represents a uniform gradient paint region without a full-size mask', () => {
    const document = createDocument('uniform gradient region', 512, 512, 'rgba')
    const layer = getActiveLayer(document)

    expect(gradientRegionSelection(document, layer, { x: 256, y: 256 }, 0, true)).toEqual({
      x: 0,
      y: 0,
      width: 512,
      height: 512
    })
  })

  it('uses visible colors and diagonal connectivity for a gradient paint region', () => {
    const document = createDocument('visible gradient region', 3, 3, 'rgba')
    const sourceLayer = getActiveLayer(document)
    const targetLayer = createSparseLayer('Target', 'rgba')
    document.layers.push(targetLayer)
    document.activeLayerId = targetLayer.id
    writeLayerColor(document, sourceLayer, 0, red)
    writeLayerColor(document, sourceLayer, 4, red)
    const sourceColorAt = (x: number, y: number) => {
      if ((x === 0 && y === 0) || (x === 1 && y === 1)) return red
      return { r: 0, g: 0, b: 0, a: 0 }
    }
    const region = gradientRegionSelection(document, targetLayer, { x: 0, y: 0 }, 0, true, { sourceColorAt, connectivity: 8 })
    expect(region?.mask ? Array.from(region.mask).filter(Boolean) : []).toHaveLength(2)
  })

  it('keeps dense opaque multi-stop gradients exact through undo and redo', () => {
    const document = createDocument('dense packed gradient', 512, 512, 'rgba')
    const layer = getActiveLayer(document)
    const stops = [
      { position: 0, color: red },
      { position: 0.5, color: green },
      { position: 1, color: blue }
    ]
    const start = { x: 0, y: 0 }
    const end = { x: 511, y: 0 }
    const sample = createGradientColorSampler(red, blue, start, end, 'none', 'linear', {}, stops)
    const edit = applyGradient(document, layer, start, end, red, blue, null, 'none', undefined, 'linear', {}, stops)

    expect(edit?.denseRegion?.count).toBeGreaterThan(0)
    for (const x of [0, 128, 256, 384, 511]) expect(readLayerColorAt(document, layer, x, 300)).toEqual(sample(x, 300))

    const history = commitPixelEdit(document, edit!, 'dense gradient')!
    history.undo()
    expect(readLayerColorAt(document, layer, 0, 300).a).toBe(0)
    expect(readLayerColorAt(document, layer, 511, 300).a).toBe(0)
    history.redo()
    for (const x of [0, 128, 256, 384, 511]) expect(readLayerColorAt(document, layer, x, 300)).toEqual(sample(x, 300))
  })

  it('does not leave a sparse layer expanded when a transparent gradient is a no-op', () => {
    const document = createDocument('sparse gradient no-op', 1024, 1024, 'rgba')
    const layer = createSparseLayer('sparse', 'rgba')
    document.layers = [layer]
    document.activeLayerId = layer.id
    const transparent = { r: 0, g: 0, b: 0, a: 0 }
    const edit = applyGradient(document, layer, { x: 0, y: 0 }, { x: 1023, y: 1023 }, transparent, transparent)
    expect(edit).toBeNull()
    expect(layer.width).toBe(1)
    expect(layer.height).toBe(1)
    expect(layer.offsetX).toBe(0)
    expect(layer.offsetY).toBe(0)
  })

  it('restores an opaque background layer after repeated dense gradient undo', () => {
    const document = createDocument('background gradient undo', 1024, 1024, 'rgba')
    const layer = getActiveLayer(document)
    layer.background = { mode: 'canvas' }
    const yellow = { r: 255, g: 230, b: 0, a: 255 }
    layer.pixels.fill(0)
    for (let offset = 0; offset < layer.pixels.length; offset += 4) {
      layer.pixels[offset] = yellow.r
      layer.pixels[offset + 1] = yellow.g
      layer.pixels[offset + 2] = yellow.b
      layer.pixels[offset + 3] = yellow.a
    }
    for (let iteration = 0; iteration < 3; iteration += 1) {
      const edit = applyGradient(document, layer, { x: 0, y: 0 }, { x: 1023, y: 0 }, red, blue)
      expect(edit).not.toBeNull()
      const history = commitPixelEdit(document, edit!, 'background gradient')!
      history.undo()
      expect(readLayerColorAt(document, layer, 512, 512)).toEqual(yellow)
    }
  })

  it('preserves pixels outside a masked dense gradient on undo and redo', () => {
    const document = createDocument('masked dense gradient', 1024, 512, 'rgba')
    const layer = getActiveLayer(document)
    const outside = { r: 12, g: 34, b: 56, a: 255 }
    for (let index = 0; index < layer.width * layer.height; index += 1) writeLayerColor(document, layer, index, outside)
    const selection = { x: 0, y: 0, width: 512, height: 512, mask: new Uint8Array(512 * 512).fill(1) }
    const edit = applyGradient(document, layer, { x: 0, y: 0 }, { x: 511, y: 0 }, red, blue, selection)
    expect(edit?.denseRegion?.count).toBeGreaterThan(0)
    const history = commitPixelEdit(document, edit!, 'masked gradient')!
    history.undo()
    expect(readLayerColorAt(document, layer, 800, 300)).toEqual(outside)
    history.redo()
    expect(readLayerColorAt(document, layer, 800, 300)).toEqual(outside)
  })

  it('uses the nearest edge stop outside the first and last positions', () => {
    const sample = createGradientColorSampler(red, blue, { x: 0, y: 0 }, { x: 4, y: 0 }, 'none', 'linear', {}, [
      { position: 0.25, color: red },
      { position: 0.75, color: blue }
    ])
    expect(sample(0, 0)).toEqual(red)
    expect(sample(1, 0)).toEqual(red)
    expect(sample(2, 0)).toEqual({ r: 128, g: 0, b: 128, a: 255 })
    expect(sample(4, 0)).toEqual(blue)
  })

  it('supports freeform stops in radial gradients and ordered dithering', () => {
    const stops = [
      { position: 0, color: red },
      { position: 0.5, color: green },
      { position: 1, color: blue }
    ]
    const radial = createGradientColorSampler(red, blue, { x: 0, y: 0 }, { x: 4, y: 4 }, 'none', 'radial', {}, stops)
    expect(radial(2, 2)).toEqual(red)
    expect(radial(2, 3)).toEqual(green)
    expect(radial(2, 4)).toEqual(blue)
    const dithered = createGradientColorSampler(red, blue, { x: 0, y: 0 }, { x: 4, y: 0 }, 'checker', 'linear', {}, stops)
    expect(dithered(0, 0)).toEqual(red)
    expect(dithered(2, 0)).toEqual(green)
    expect(dithered(4, 0)).toEqual(blue)
  })

  it('matches marquee-style center and proportional modifiers for radial geometry', () => {
    expect(resolveRadialGradientGeometry({ x: 0, y: 0 }, { x: 8, y: 4 })).toEqual({
      center: { x: 4, y: 2 },
      radiusX: 4,
      radiusY: 2
    })
    expect(resolveRadialGradientGeometry({ x: 3, y: 3 }, { x: 7, y: 5 }, { fromCenter: true })).toEqual({
      center: { x: 3, y: 3 },
      radiusX: 4,
      radiusY: 2
    })
    expect(resolveRadialGradientGeometry({ x: 0, y: 0 }, { x: 4, y: 2 }, { proportional: true })).toEqual({
      center: { x: 2, y: 2 },
      radiusX: 2,
      radiusY: 2
    })
    expect(resolveRadialGradientGeometry({ x: 0, y: 0 }, { x: 4, y: 2 }, { fromCenter: true, proportional: true })).toEqual({
      center: { x: 0, y: 0 },
      radiusX: 4,
      radiusY: 4
    })
  })

  it('keeps a zero-width radial axis finite and confined to its center line', () => {
    const start = { x: 0, y: 0 }
    const end = { x: 4, y: 0 }
    expect(gradientAmountAt(2, 0, start, end, 'radial')).toBe(0)
    expect(gradientAmountAt(0, 0, start, end, 'radial')).toBe(1)
    expect(gradientAmountAt(2, 1, start, end, 'radial')).toBe(1)
  })

  it('applies radial gradients through the same undoable edit path', () => {
    const document = createDocument('radial gradient', 5, 5, 'rgba')
    const layer = getActiveLayer(document)
    const edit = applyGradient(document, layer, { x: 0, y: 0 }, { x: 4, y: 4 }, red, blue, null, 'none', undefined, 'radial')

    expect(edit).not.toBeNull()
    expect(readLayerColorAt(document, layer, 2, 2)).toEqual(red)
    expect(readLayerColorAt(document, layer, 2, 3)).toEqual({ r: 128, g: 0, b: 128, a: 255 })
    expect(readLayerColorAt(document, layer, 2, 4)).toEqual(blue)
    expect(readLayerColorAt(document, layer, 0, 0)).toEqual(blue)
  })





  it('uses six stages for directional gradient dithering', () => {
    const samples = [
      { mode: 'diagonal' as const, low: { x: 2, y: 0 }, high: { x: 4, y: 0 } },
      { mode: 'diagonal-reverse' as const, low: { x: 2, y: 0 }, high: { x: 4, y: 0 } },
      { mode: 'horizontal' as const, low: { x: 0, y: 2 }, high: { x: 0, y: 4 } },
      { mode: 'vertical' as const, low: { x: 2, y: 0 }, high: { x: 4, y: 0 } }
    ]
    for (const sample of samples) {
      expect(ditherStageCount(sample.mode)).toBe(6)
      expect(gradientColorForAmount(red, blue, 0.5, sample.low.x, sample.low.y, sample.mode)).toEqual(blue)
      expect(gradientColorForAmount(red, blue, 0.5, sample.high.x, sample.high.y, sample.mode)).toEqual(red)
    }
  })









  it('maps indexed gradients to the existing palette without inserting colors', () => {
    const document = createDocument('indexed gradient', 3, 1, 'indexed')
    const layer = getActiveLayer(document)
    const startColor = { r: 200, g: 10, b: 20, a: 255 }
    const endColor = { r: 20, g: 30, b: 220, a: 255 }
    const originalPalette = document.palette.map((entry) => ({ ...entry, color: { ...entry.color } }))

    applyGradient(document, layer, { x: 0, y: 0 }, { x: 2, y: 0 }, startColor, endColor)

    expect([0, 1, 2].map((x) => readLayerColorAt(document, layer, x, 0))).toEqual([
      { r: 24, g: 27, b: 33, a: 255 },
      { r: 24, g: 27, b: 33, a: 255 },
      { r: 41, g: 121, b: 255, a: 255 }
    ])
    expect(document.palette).toEqual(originalPalette)
  })
})
