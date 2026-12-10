import type { GeneralStrokeMove } from './canvas-general-raster-worker-protocol'

// A released pointer no longer constrains latency, so the remaining backlog may
// travel in large messages instead of one frame-sized batch per animation frame.
export const RELEASE_SAMPLES_PER_MOVE = 512

export interface StrokeSampleBatch {
  pointerType: string
  samples: GeneralStrokeMove['samples']
  /** Cursor after the batch. */
  nextMove: number
  /** Samples left on an entry the batch only partly consumed. */
  remainder?: GeneralStrokeMove
}

/** Merge queued moves of one pointer type into a single worker message. */
export function takeStrokeSamples(moves: readonly GeneralStrokeMove[], nextMove: number, limit: number): StrokeSampleBatch | null {
  const head = moves[nextMove]
  if (!head) return null
  const cap = Math.max(1, Math.trunc(limit))
  const samples: GeneralStrokeMove['samples'] = []
  let cursor = nextMove
  while (cursor < moves.length && samples.length < cap) {
    const move = moves[cursor]
    if (move.pointerType !== head.pointerType) break
    const take = Math.min(cap - samples.length, move.samples.length)
    for (let i = 0; i < take; i++) samples.push(move.samples[i])
    if (take < move.samples.length) {
      // Keep the untouched tail on the same entry so the caller can resume it.
      return { pointerType: head.pointerType, samples, nextMove: cursor + 1, remainder: { pointerType: move.pointerType, samples: move.samples.slice(take) } }
    }
    cursor++
  }
  return samples.length ? { pointerType: head.pointerType, samples, nextMove: cursor } : null
}
