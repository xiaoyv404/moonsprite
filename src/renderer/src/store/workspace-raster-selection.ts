import { deferRasterSelection } from '@/core/pending-solid-fill'
import { workspaceForDocument } from './workspace-document-commands'
import type { WorkspaceData, WorkspaceState } from './workspace-state'

/** Timeline navigation must wait for a released brush to finish writing its
 * original cel. Bind the request to the document that received the click. */
export function afterReleasedRaster<Args extends unknown[]>(get: () => WorkspaceData, command: (...args: Args) => void,
  scoped: (state: WorkspaceState) => (...args: Args) => void): (...args: Args) => void {
  return (...args) => {
    const { activeId, sessions } = get()
    if (activeId && deferRasterSelection(activeId, () => {
      const state = get()
      const source = sessions.find(session => session.document.id === activeId)
      if (!source || !state.sessions.includes(source)) return
      if (state.activeId === activeId) command(...args)
      else scoped(workspaceForDocument(activeId))(...args)
    })) return
    command(...args)
  }
}
