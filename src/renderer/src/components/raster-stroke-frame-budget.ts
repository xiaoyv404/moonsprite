// Chooses how many pointer samples one worker move may paint before it must
// reply, from the frame intervals the main thread is actually achieving.
//
// A fixed count cannot fit every display and brush: 64 samples of a small brush
// on a fast screen take far less time than 64 samples of a large brush over
// existing ink. A frame-relative budget keeps each reply inside a frame while
// leaving the main thread time to publish the patches and composite.

export const MIN_SAMPLES_PER_MOVE = 1
export const MAX_SAMPLES_PER_MOVE = 256
// Keep half of a frame for publishing patches, compositing and input.
const frameShare = 0.5
const defaultFrameMs = 1000 / 60

export class StrokeFrameBudget {
  private intervals: number[] = []
  private last: number | null = null
  private measured = 0

  /** Feed one animation-frame timestamp. Cheap enough to call every frame. */
  observe(now: number): void {
    if (this.last !== null) {
      const interval = now - this.last
      // Ignore the first frame after a stall and absurd values; they describe a
      // one-off pause rather than the rate this display can sustain.
      if (interval > 0 && interval < 250) {
        this.intervals.push(interval)
        if (this.intervals.length > 8) this.intervals.shift()
        this.measured++
      }
    }
    this.last = now
  }

  /** Recent frame interval in ms. Falls back to 60 Hz until frames are seen. */
  frameMs(): number {
    if (!this.intervals.length) return defaultFrameMs
    // Median resists a single slow frame better than the mean.
    const sorted = [...this.intervals].sort((a, b) => a - b)
    return sorted[Math.floor(sorted.length / 2)]
  }

  /**
   * Samples allowed in the next move.
   * @param msPerSample Recent main-thread cost of publishing one sample's patches.
   * A whole message round trip must not be used here: it also contains the frame's
   * compositing, which does not shrink with the batch and would collapse the budget.
   */
  samplesPerMove(msPerSample: number): number {
    const budgetMs = this.frameMs() * frameShare
    if (!(msPerSample > 0) || !Number.isFinite(msPerSample)) return MIN_SAMPLES_PER_MOVE
    const affordable = Math.floor(budgetMs / msPerSample)
    // Always make progress, and never let an unusually cheap brush send an
    // unbounded batch that would starve input and cancellation.
    return Math.max(MIN_SAMPLES_PER_MOVE, Math.min(MAX_SAMPLES_PER_MOVE, affordable))
  }

  /** Whether real frames have been observed yet. */
  get calibrated(): boolean { return this.measured > 0 }
}
