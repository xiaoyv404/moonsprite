// A document can be visible in several canvas panes. Serialize background pixel
// edits and the history commands that depend on their published pixels.
interface PendingAction {
  kind: 'fill' | 'stroke' | 'gesture' | 'history' | 'selection'
  owner?: object
  controller: AbortController
  run: (signal: AbortSignal) => Promise<void> | void
  onError: (error: unknown) => void
}
interface EditQueue {
  actions: PendingAction[]
  executingHistory: boolean
  done: Promise<void>
}
const queues = new Map<string, EditQueue>()

const dispatchScopes = new Map<string, (action: PendingAction) => void>()

async function execute(action: PendingAction): Promise<void> {
  try {
    if (!action.controller.signal.aborted) await action.run(action.controller.signal)
  } catch (error) {
    action.onError(error)
  }
}

async function drain(id: string, queue: EditQueue): Promise<void> {
  try {
    while (queue.actions.length) {
      await execute(queue.actions[0])
      queue.actions.shift()
    }
  } finally {
    queues.delete(id)
  }
}

function reportErrorsFor(id: string): PendingAction['onError'] {
  return queues.get(id)?.actions[0]?.onError ?? console.error
}

export function hasPendingRasterStroke(id: string): boolean {
  return queues.get(id)?.actions.some(action => (action.kind === 'stroke' || action.kind === 'gesture') && !action.controller.signal.aborted) === true
}

const releasedInputs = new WeakSet<AbortController>()

export function markRasterInputReleased(controller: AbortController | undefined): void {
  if (controller) releasedInputs.add(controller)
}

/** Open gestures can still cancel when selection changes. Released gestures
 * own their original editing surface until their final packet is committed. */
export function deferRasterSelection(id: string, command: () => void): boolean {
  const queue = queues.get(id)
  if (!queue || dispatchScopes.has(id) || !queue.actions.some(action => releasedInputs.has(action.controller) && !action.controller.signal.aborted)) return false
  return deferCommand(id, 'selection', command)
}

export function hasPendingRasterSelection(id: string): boolean {
  const queue = queues.get(id)
  return !!queue && !queue.executingHistory && !dispatchScopes.has(id) && queue.actions.some(action => action.kind === 'selection')
}

function enqueue(id: string, action: PendingAction): AbortController {
  const dispatch = dispatchScopes.get(id)
  if (dispatch && (action.kind === 'stroke' || action.kind === 'fill')) {
    dispatch(action)
    return action.controller
  }
  const queue = queues.get(id)
  if (queue) queue.actions.push(action)
  else {
    // Publish the barrier before starting the first action: it may dispatch a
    // synchronous workspace notification that itself requests save or undo.
    let resolve!: () => void
    const done = new Promise<void>(settle => { resolve = settle })
    const next = { actions: [action], executingHistory: false, done }
    queues.set(id, next)
    void drain(id, next).finally(resolve)
  }
  return action.controller
}

export function enqueueSolidFill(id: string, owner: object, run: PendingAction['run'], onError: PendingAction['onError'] = reportErrorsFor(id)): AbortController {
  return enqueue(id, { kind: 'fill', owner, run, onError, controller: new AbortController() })
}

export function enqueueRasterStroke(id: string, owner: object, run: PendingAction['run'], onError: PendingAction['onError'] = reportErrorsFor(id)): AbortController {
  return enqueue(id, { kind: 'stroke', owner, run, onError, controller: new AbortController() })
}

/** Reserve the pointer's position relative to history commands at physical down.
 * Raster work started by its delayed dispatch belongs to the same reservation. */
export function enqueueRasterGesture(id: string, owner: object,
  run: (signal: AbortSignal, dispatch: <T>(callback: () => T) => T) => void | Promise<void>,
  onError: PendingAction['onError'] = reportErrorsFor(id)): AbortController {
  const controller = new AbortController()
  return enqueue(id, { kind: 'gesture', owner, controller, onError, run: async signal => {
    let children: Promise<void> | undefined
    const spawn = (child: PendingAction) => {
      const abort = () => child.controller.abort()
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
      const start = () => execute(child).finally(() => signal.removeEventListener('abort', abort))
      children = children ? children.then(start) : start()
    }
    const dispatch = <T>(callback: () => T): T => {
      const previous = dispatchScopes.get(id)
      dispatchScopes.set(id, spawn)
      try { return callback() } finally {
        if (previous) dispatchScopes.set(id, previous)
        else dispatchScopes.delete(id)
      }
    }
    try { await run(signal, dispatch) } finally { await children }
  } })
}

/** Resolves when all edits and deferred commands in the document have settled. */
export function pendingRasterEditsDone(id: string): Promise<void> | null {
  return queues.get(id)?.done ?? null
}

export const pendingSolidFillsDone = pendingRasterEditsDone

export function cancelPendingSolidFills(id: string, owner?: object): boolean {
  const queue = queues.get(id)
  if (!queue) return false
  let cancelled = false
  for (const action of queue.actions) {
    if (action.kind !== 'fill' || (owner && action.owner !== owner)) continue
    action.controller.abort()
    cancelled = true
  }
  return cancelled
}

export function deferRasterHistory(id: string, command: () => void): boolean {
  return deferCommand(id, 'history', command)
}

function deferCommand(id: string, kind: 'history' | 'selection', command: () => void): boolean {
  const queue = queues.get(id)
  if (!queue || queue.executingHistory || !queue.actions.some(action => !action.controller.signal.aborted)) return false
  enqueue(id, { kind, controller: new AbortController(), onError: reportErrorsFor(id), run: () => {
    queue.executingHistory = true
    try { command() } finally { queue.executingHistory = false }
  } })
  return true
}
