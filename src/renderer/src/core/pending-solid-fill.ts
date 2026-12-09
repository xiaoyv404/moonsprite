// A document can be visible in several canvas panes. All of its pending bucket
// clicks and history commands share the same order, including after pointerup.
interface PendingAction {
  owner?: object
  controller: AbortController
  run: (signal: AbortSignal) => Promise<void> | void
}
interface FillQueue {
  actions: PendingAction[]
  onError: (error: unknown) => void
  executingHistory: boolean
  done?: Promise<void>
}
const queues = new Map<string, FillQueue>()

async function drain(id: string, queue: FillQueue): Promise<void> {
  try {
    while (queue.actions.length) {
      const action = queue.actions[0]
      try {
        if (!action.controller.signal.aborted) await action.run(action.controller.signal)
      } catch (error) {
        queue.onError(error)
      } finally {
        queue.actions.shift()
      }
    }
  } finally {
    queues.delete(id)
  }
}

export function enqueueSolidFill(id: string, owner: object, run: PendingAction['run'], onError: FillQueue['onError'] = console.error): AbortController {
  const action = { owner, controller: new AbortController(), run }
  const queue = queues.get(id)
  if (queue) queue.actions.push(action)
  else {
    const next: FillQueue = { actions: [action], executingHistory: false, onError }
    queues.set(id, next)
    next.done = drain(id, next)
  }
  return action.controller
}

/** Resolves when every queued command has completed, failed with feedback, or been cancelled. */
export function pendingSolidFillsDone(id: string): Promise<void> | null {
  return queues.get(id)?.done ?? null
}

export function cancelPendingSolidFills(id: string, owner?: object): boolean {
  const queue = queues.get(id)
  if (!queue) return false
  let cancelled = false
  for (const action of queue.actions) {
    if (owner && action.owner !== owner) continue
    action.controller.abort()
    cancelled = true
  }
  return cancelled
}

export function deferSolidFillHistory(id: string, command: () => void): boolean {
  const queue = queues.get(id)
  if (!queue || queue.executingHistory || !queue.actions.some(action => !action.controller.signal.aborted)) return false
  queue.actions.push({ controller: new AbortController(), run: () => {
    queue.executingHistory = true
    try { command() } finally { queue.executingHistory = false }
  } })
  return true
}
