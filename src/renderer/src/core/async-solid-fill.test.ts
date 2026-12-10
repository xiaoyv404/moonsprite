import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeSolidFill } from '../workers/solid-fill.worker'
import { requestSolidFill, type SolidFillRequest } from './async-solid-fill'

const request = (rows: string[], x = 0, y = 0): SolidFillRequest => {
  // Exercise exact RGB matches even at zero alpha and non-aligned source views.
  const pixels = new Uint8ClampedArray(new ArrayBuffer(rows.join('').length * 4 + 1), 1)
  for (const [i, value] of Array.from(rows.join('')).entries()) pixels[i * 4] = value === '.' ? 1 : 2
  return { pixels, width: rows[0].length, height: rows.length, x, y, after: 0xff040302 }
}

describe('solid fill spans', () => {
  it('fills maximal spans around holes, excluding diagonal contacts and row wrapping', () => {
    const input = request(['#....#', '#.##.#', '##...#', '.####.'], 1)
    const original = input.pixels.slice()
    const result = computeSolidFill(input)!
    expect(result.before).toBe(1)
    expect(result.after).toBe(0xff040302)
    expect(result.dirtyRect).toEqual({ x: 1, y: 0, width: 4, height: 3 })
    const pairs = Array.from({ length: result.runs.length / 2 }, (_, i) => [...result.runs.subarray(i * 2, i * 2 + 2)])
    expect(pairs.sort(([a], [b]) => a - b)).toEqual([[1, 4], [7, 1], [10, 1], [14, 3]])
    expect(input.pixels).toEqual(original)
  })

  it('grows the span queue without duplicating pixels when paths reconnect', () => {
    const input = request(Array.from({ length: 160 }, (_, y) => y % 2 ? '.#.'.repeat(32) : '.'.repeat(96)))
    const result = computeSolidFill(input)!
    const hits = new Uint8Array(input.width * input.height)
    for (let i = 0; i < result.runs.length; i += 2) {
      const start = result.runs[i], length = result.runs[i + 1]
      expect(start % input.width + length).toBeLessThanOrEqual(input.width)
      for (let j = start; j < start + length; j++) hits[j]++
    }
    expect(hits.every((v, i) => v === (input.pixels[i * 4] === 1 ? 1 : 0))).toBe(true)
  })

  it('returns a no-op on identical RGBA and rejects invalid inputs', () => {
    const input = request(['..'])
    expect(computeSolidFill({ ...input, after: 1 })).toBeNull()
    expect(() => computeSolidFill({ ...input, x: 2 })).toThrow(RangeError)
    expect(() => computeSolidFill({ ...input, height: 3 })).toThrow(RangeError)
  })
})

describe('solid fill worker client', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('cancels before snapshot allocation', async () => {
    const worker = vi.fn()
    vi.stubGlobal('Worker', worker)
    const controller = new AbortController()
    const promise = requestSolidFill(request(['.']), controller.signal)
    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(worker).not.toHaveBeenCalled()
  })

  it('checks cancellation between snapshot slices', async () => {
    const worker = vi.fn()
    vi.stubGlobal('Worker', worker)
    const controller = new AbortController()
    let tick = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (tick += 4))
    try {
      const input = { ...request(['.']), width: 262144, pixels: new Uint8ClampedArray(4 * 262144) }
      const promise = requestSolidFill(input, controller.signal)
      setTimeout(() => controller.abort(), 0)
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
      expect(clock).toHaveBeenCalled()
      expect(worker).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  it.each(['abort', 'messageerror', 'error', 'postMessage', 'success'])('releases its worker after %s', async outcome => {
    const controller = new AbortController()
    const input = request(['..'])
    const terminate = vi.fn()
    vi.stubGlobal('Worker', class {
      terminate = terminate
      onmessage!: (event: { data: unknown }) => void
      onmessageerror!: () => void
      postMessage(message: SolidFillRequest, transfers: Transferable[]) {
        expect(message.pixels.buffer).not.toBe(input.pixels.buffer)
        expect(transfers).toEqual([message.pixels.buffer])
        if (outcome === 'abort') controller.abort()
        else if (outcome === 'messageerror') this.onmessageerror()
        else if (outcome === 'error') this.onmessage({ data: { error: 'compute failed' } })
        else if (outcome === 'postMessage') throw new Error('transfer failed')
        else this.onmessage({ data: { result: computeSolidFill(message) } })
      }
    })
    const promise = requestSolidFill(input, controller.signal)
    if (outcome === 'success') expect(await promise).toEqual(computeSolidFill(input))
    else if (outcome === 'abort') await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    else await expect(promise).rejects.toThrow(/decoded|compute failed|transfer failed/)
    expect(terminate).toHaveBeenCalledOnce()
  })
})
