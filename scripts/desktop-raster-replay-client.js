// Vite includes this module in the benchmark harness only for a desktop replay build.
const nextReplayFrame = () => new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('Native benchmark window did not produce an animation frame')), 4000)
  requestAnimationFrame(() => { clearTimeout(timeout); resolve(performance.now()) })
})

// Observe the stage's backing-store pixels on a rendering opportunity. This is
// an upper bound for canvas drawing, not a monitor scanout timestamp.
async function preparePresentationProbe(canvas, box, down, up, color) {
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Stage readback requires a 2D context')
  const read = point => {
    const x = Math.floor((point.clientX - box.left) * canvas.width / box.width)
    // The end pointer's brush cursor overlaps its center even after undo.
    // Sample behind the cursor, inside the final curved segment's footprint.
    const y = Math.floor((point.clientY - box.top - (point === up ? 38 : 0)) * canvas.height / box.height)
    return Array.from(context.getImageData(x, y, 1, 1).data).join(',')
  }
  const target = [color.r, color.g, color.b, color.a].join(',')
  const deadline = performance.now() + 3000
  let preFrame = await nextReplayFrame(), strokeFrame, before
  do {
    strokeFrame = await nextReplayFrame()
    before = [read(down), read(up)]
    if (!before.includes(target)) break
    if (performance.now() >= deadline) throw new Error('Stage did not clear the preceding stroke after undo: ' + JSON.stringify(before))
    preFrame = strokeFrame
  } while (true)
  return async (startedAt, committed) => {
    let lastFrame = strokeFrame, firstFrameMs, firstPaintedMs, endPaintedMs, frames = 0, maxFrameIntervalMs = 0
    let bothPaintedAndCommitted = false
    while (performance.now() - startedAt < 10000) {
      const now = await nextReplayFrame()
      frames++
      firstFrameMs ??= now - startedAt
      maxFrameIntervalMs = Math.max(maxFrameIntervalMs, now - lastFrame)
      lastFrame = now
      const startPixel = read(down), endPixel = read(up)
      const observed = performance.now() - startedAt
      if (startPixel === target) firstPaintedMs ??= observed
      if (endPixel === target) endPaintedMs ??= observed
      if (bothPaintedAndCommitted) return {
        preFrameIntervalMs: strokeFrame - preFrame, firstFrameMs, firstPaintedMs, endPaintedMs,
        frameAfterPaintMs: observed, maxFrameIntervalMs, frames, before, target
      }
      if (firstPaintedMs !== undefined && endPaintedMs !== undefined && committed()) bothPaintedAndCommitted = true
    }
    throw new Error('Stroke pixel missing on stage: ' + JSON.stringify({ before, last: [read(down), read(up)], target }))
  }
}

async function runRasterReplay({ token, repeats, presentation, scenario }) {
  const workerTrace = []
  window.addEventListener('error', e => workerTrace.push('page error: ' + e.message + ' ' + e.error?.stack))
  window.addEventListener('unhandledrejection', e => workerTrace.push('rejection: ' + e.reason))
  const post = value => fetch('/' + token, { method: 'POST', body: JSON.stringify(value) })
  const waitFor = async (check, label) => {
    const deadline = performance.now() + 12000
    while (!check()) {
      if (performance.now() > deadline) throw new Error('Timed out waiting for ' + label + ': ' + JSON.stringify({ workerTrace, status: document.querySelector('.statusbar')?.textContent, message: useWorkspace.getState().message }))
      await new Promise(resolve => setTimeout(resolve, 4))
    }
  }
  try {
    await waitFor(() => window.__moonSpritePerformanceHarness && document.querySelector('.start-action'), 'home')
    const advanced = scenario !== 'ordinary'
    const expand = scenario === 'expansion'
    const doc = createDocument('Raster replay', expand ? 64 : 8737, expand ? 64 : 6661, 'rgba', false)
    doc.width = doc.height = 6400
    const layer = doc.layers[0]
    layer.offsetX = expand ? 3168 : -1168
    layer.offsetY = expand ? 3168 : -130
    const geometry = () => [layer.width, layer.height, layer.offsetX, layer.offsetY]
    const initialLayer = geometry()
    Object.assign(doc.animation.cels[0].surface, { offsetX: layer.offsetX, offsetY: layer.offsetY })
    // A dense, opaque fixture with a uniform background avoids retaining a project file.
    new Uint32Array(layer.pixels.buffer).fill(0xff423124)
    addDocument(doc)
    const state = useWorkspace.getState()
    // Configure this in-memory session without persisting the developer's tool preferences.
    state.mutateActive(session => Object.assign(session, {
      tool: 'pencil', brushSize: 64, primaryColor: { r: 41, g: 121, b: 255, a: 255 },
      brushTexture: 'solid', brushShape: 'round', brushOpacity: 100, perfectPixels: scenario === 'perfect-pixel',
      brushImage: null, brushImageId: null, brushAngle: 0,
      symmetryAxes: { horizontal: false, vertical: false, diagonalUp: false, diagonalDown: false, rotational: false },
      brushDynamics: { ...session.brushDynamics, effects: Object.fromEntries(Object.entries(session.brushDynamics.effects).map(([key, mapping]) => [key, { ...mapping, sensor: scenario === 'pressure' && key === 'size' ? 'pressure' : null }])) },
      brushDither: { ...session.brushDither, enabled: false }
    }), false)
    resetScenario({ ...activeView(), zoom: 1, panX: 0, panY: 0 })
    await waitFor(() => document.querySelector('canvas.stage-canvas'), 'canvas')
    document.querySelector('.latest-release-modal footer button')?.click()
    await new Promise(resolve => setTimeout(resolve, 500))
    const canvas = document.querySelector('canvas.stage-canvas')
    const box = canvas.getBoundingClientRect()
    const centerX = Math.round(box.x + box.width / 2)
    const centerY = Math.round(box.y + box.height / 2)
    if (document.elementFromPoint(centerX, centerY) !== canvas) throw new Error('Replay canvas obstructed')
    // DOM-dispatched capture has no OS pointer. Only the synthetic pointer uses this shim.
    canvas.setPointerCapture = () => {}
    const event = (type, x, y) => new PointerEvent(type, {
      bubbles: true, pointerId: 99, pointerType: scenario === 'pressure' ? 'pen' : 'mouse', isPrimary: true, button: type === 'pointermove' ? -1 : 0,
      buttons: type === 'pointerup' ? 0 : 1, pressure: type === 'pointerup' ? 0 : scenario === 'pressure' ? 0.15 + 0.8 * ((x - centerX + 180) / 360) : 0.5, clientX: x, clientY: y
    })
    const digest = async () => {
      const current = activeSession().document.layers[0]
      let pixels = current.pixels
      if (expand) {
        pixels = new Uint8Array(doc.width * doc.height * 4)
        for (let y = 0; y < current.height; y++) {
          pixels.set(current.pixels.subarray(y * current.width * 4, (y + 1) * current.width * 4), ((y + current.offsetY) * doc.width + current.offsetX) * 4)
        }
      }
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', pixels))
      return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
    }
    const before = await digest()
    let workerPatches = 0
    let workerFirstPatchAt = null
    let workerPatchBytes = 0
    const NativeWorker = window.Worker
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        super(url, options)
        if (options?.name !== (advanced ? 'moonsprite-general-raster-stroke' : 'moonsprite-raster-stroke')) return
        workerTrace.push('created')
        this.addEventListener('error', e => workerTrace.push('error: ' + e.message))
        this.addEventListener('message', e => {
          const response = advanced ? e.data : e.data.response
          workerTrace.push(response.type === 'error' ? response.message : response.type)
          if (response.type === 'patch') {
            workerPatches++
            workerFirstPatchAt ??= performance.now()
            for (const field of Object.values(response.points)) if (ArrayBuffer.isView(field)) workerPatchBytes += field.byteLength
          }
        })
      }
    }
    for (let rep = 1; rep <= repeats; rep++) for (const ink of advanced ? ['simple'] : ['simple', 'copy-alpha-color']) {
      state.mutateActive(session => { session.inkMode = ink }, false)
      for (const moveSamples of advanced ? [185] : [185, 284, 348]) {
        const down = event('pointerdown', centerX - 180, centerY)
        const points = Array.from({ length: moveSamples }, (_, index) => {
          const t = (index + 1) / moveSamples
          return event('pointermove', centerX - 180 + Math.round(360 * t), centerY + Math.round(Math.sin(t * 4 * Math.PI) * 72))
        })
        const move = points.at(-1)
        Object.defineProperty(move, 'getCoalescedEvents', { value: () => points })
        const up = event('pointerup', move.clientX, move.clientY)
        const history = activeSession().history
        const position = history.position
        workerTrace.length = 0
        workerPatches = 0
        workerFirstPatchAt = null
        workerPatchBytes = 0
        const observe = presentation ? await preparePresentationProbe(canvas, box, down, up, activeSession().primaryColor) : null
        const start = performance.now()
        canvas.dispatchEvent(down)
        const moveStart = performance.now()
        canvas.dispatchEvent(move)
        const upStart = performance.now()
        canvas.dispatchEvent(up)
        const upEnd = performance.now()
        const committed = () => history.position > position
        const frames = observe?.(start, committed)
        await waitFor(committed, 'stroke commit')
        const completionMs = performance.now() - start
        const stagePresentation = await frames
        const historyEntries = history.position - position
        const finalLayer = geometry()
        const after = await digest()
        state.undo()
        await waitFor(() => history.position === position, 'undo')
        const undoneLayer = geometry()
        const undone = await digest()
        state.redo()
        await waitFor(() => history.position === position + 1, 'redo')
        const redone = await digest()
        await post({ rep, scenario, ink, moveSamples, brushSize: 64, canvas: [doc.width, doc.height], layer: initialLayer, finalLayer, undoneLayer, redoneLayer: geometry(),
          tauri: Boolean(window.__TAURI_INTERNALS__), visible: document.visibilityState === 'visible', userAgent: navigator.userAgent,
          workerPatches, workerPatchBytes, firstWorkerPatchMs: workerFirstPatchAt === null ? null : workerFirstPatchAt - start, downMs: moveStart - start, moveMs: upStart - moveStart, upMs: upEnd - upStart,
          completionMs, stagePresentation, historyEntries, before, after, undone, redone })
        state.undo()
        await waitFor(() => history.position === position, 'reset')
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    await post({ done: true })
  } catch (error) { await post({ error: String(error) + '\n' + error.stack }) }
}
