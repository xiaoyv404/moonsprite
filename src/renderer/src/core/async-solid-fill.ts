import { cooperativeCopy } from './cooperative-copy'

export interface SolidFillRequest {
  pixels: Uint8ClampedArray
  width: number
  height: number
  x: number
  y: number
  after: number
}

export interface SolidFillResult {
  before: number
  after: number
  /** Pairs of storage-local pixel indices and horizontal lengths. */
  runs: Uint32Array
  dirtyRect: { x: number; y: number; width: number; height: number }
}

export type SolidFillReply = { result: SolidFillResult | null } | { error: string }

const cancelled = () => new DOMException('Solid fill cancelled', 'AbortError')

export async function requestSolidFill(request: SolidFillRequest, signal: AbortSignal): Promise<SolidFillResult | null> {
  if (signal.aborted) throw cancelled()
  if (typeof Worker === 'undefined') throw new Error('Web Workers are unavailable')
  // Let pointer input finish before allocating the independent transfer buffer.
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  if (signal.aborted) throw cancelled()
  const pixels = await cooperativeCopy(request.pixels, () => {
    if (signal.aborted) throw cancelled()
    return true
  })
  if (signal.aborted) throw cancelled()
  const worker = new Worker(new URL('../workers/solid-fill.worker.ts', import.meta.url), { type: 'module', name: 'moonsprite-solid-fill' })
  let abort: (() => void) | undefined
  try {
    return await new Promise<SolidFillResult | null>((resolve, reject) => {
      abort = () => reject(cancelled())
      signal.addEventListener('abort', abort, { once: true })
      worker.onerror = event => reject(new Error(event.message || 'Solid fill worker failed'))
      worker.onmessageerror = () => reject(new Error('Solid fill worker message could not be decoded'))
      worker.onmessage = (event: MessageEvent<SolidFillReply>) => {
        const reply = event.data
        if (reply && typeof reply === 'object' && 'result' in reply) resolve(reply.result)
        else reject(new Error(reply?.error || 'Invalid solid fill worker reply'))
      }
      worker.postMessage({ ...request, pixels } satisfies SolidFillRequest, [pixels.buffer])
    })
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
    worker.terminate()
  }
}
