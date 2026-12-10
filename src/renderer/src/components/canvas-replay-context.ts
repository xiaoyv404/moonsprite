import type { ViewState } from '@shared/types-view'
import { useWorkspace } from '@/store/workspace'
import { workspaceForDocument } from '@/store/workspace-document-commands'

interface ReplayContext {
  documentId: string
  released: boolean
  bounds: DOMRect
  size: { width: number; height: number }
  view: ViewState
}
let current: ReplayContext | null = null

export function withCanvasReplay(context: ReplayContext, callback: () => void): void {
  const previous = current
  current = context
  try { callback() } finally { current = previous }
}
export function canvasReplayFor(id: string) { return current?.documentId === id ? current : null }
export function isReleasedCanvasReplay(id: string): boolean { return canvasReplayFor(id)?.released === true }
export function canvasInputWorkspace(id: string) {
  return canvasReplayFor(id) ? workspaceForDocument(id) : useWorkspace.getState()
}
