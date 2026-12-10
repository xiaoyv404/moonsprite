/** One queue per canvas, not per document: split views have independent surfaces.
 * Scene damage stays in the document composite cache; these requests describe
 * which display surfaces need presenting, never the extent of document damage. */
export type CanvasFrameRequest = 'scene' | 'selection' | 'brush' | 'hover-status'

interface FramePorts<Input> {
  requestFrame(run: () => void): number
  cancelFrame(id: number): void
  visible(): boolean
  /** Capture diagnostics only on the first request in a batch. */
  queued(): number | null
  started(queuedAt: number | null): void
  /** Returns the publication for this scene, or nothing if no surface was available. */
  scene(input: Input): (() => void) | void
  capture(): Input
  selection(input: Input): void
  brush(input: Input): void
  hoverStatus(input: Input): void
}

export class CanvasFramePipeline<Input> {
  private frame: number | null = null
  private queuedAt: number | null = null
  private pending = new Set<CanvasFrameRequest>()
  private running = false

  constructor(private readonly ports: FramePorts<Input>) {}

  request(kind: CanvasFrameRequest): void {
    if (!this.ports.visible()) return
    this.pending.add(kind)
    if (this.frame !== null) return
    this.queuedAt = this.ports.queued()
    this.frame = this.ports.requestFrame(() => this.drain())
  }

  /** ResizeObserver and immediate previews must finish before browser paint. */
  presentNow(): void {
    if (this.running) { this.request('scene'); return }
    if (this.frame !== null) this.ports.cancelFrame(this.frame)
    this.pending.add('scene')
    this.drain()
  }

  cancel(): void {
    if (this.frame !== null) this.ports.cancelFrame(this.frame)
    this.frame = null
    this.queuedAt = null
    this.pending.clear()
  }

  private drain(): void {
    const batch = this.pending, queuedAt = this.queuedAt
    this.pending = new Set()
    this.queuedAt = null
    this.frame = null
    if (!this.ports.visible()) return
    this.running = true
    try {
      this.ports.started(queuedAt)
      const input = this.ports.capture()
      const scene = batch.has('scene')
      const publish = scene ? this.ports.scene(input) : undefined
      if (scene || batch.has('selection')) this.ports.selection(input)
      if (scene || batch.has('brush')) this.ports.brush(input)
      if (publish) publish()
      else if (batch.has('hover-status')) this.ports.hoverStatus(input)
    } finally { this.running = false }
  }
}
