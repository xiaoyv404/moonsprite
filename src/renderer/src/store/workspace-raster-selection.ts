import { deferRasterSelection } from '@/core/pending-solid-fill'
import type { WorkspaceData } from './workspace-state'

/** Timeline navigation must wait for a released brush to finish writing its
 * original cel. Bind the request to the document that received the click. */
export function afterReleasedRaster<Args extends unknown[]>(get: () => WorkspaceData, command: (...args: Args) => void): (...args: Args) => void {
  return (...args) => {
    const id = get().activeId
    if (id && deferRasterSelection(id, () => { if (get().activeId === id) command(...args) })) return
    command(...args)
  }
}
