import { createWorkspaceSessionCommands } from './workspace-commands-session'
import { createWorkspaceSliceCommands } from './workspace-commands-slice'
import { createWorkspaceToolCommands } from './workspace-commands-tool'
import { createWorkspaceColorCommands } from './workspace-commands-color'
import { createWorkspaceViewSelectionCommands } from './workspace-commands-view-selection'
import { createWorkspaceHistoryCommands } from './workspace-commands-history'
import { createWorkspaceTilemapCommands } from './workspace-commands-tilemap'
import { createWorkspaceFreeTileCommands } from './workspace-commands-free-tile'
import { createWorkspaceAnimationCommands } from './workspace-commands-animation'
import { createWorkspaceLayerCommands } from './workspace-commands-layer'
import { createWorkspaceClipboardCommands } from './workspace-commands-clipboard'
import { createWorkspaceDocumentIoCommands } from './workspace-commands-document-io'
import { createWorkspaceRecoveryCommands } from './workspace-commands-recovery'
import { createWorkspaceUiCommands } from './workspace-commands-ui'
import type { WorkspaceCommandContext } from './workspace-command-context'
import type { WorkspaceState } from './workspace-state'
import type { WorkspaceServices } from './workspace-services'

export function createWorkspaceCommands(context: WorkspaceCommandContext<keyof WorkspaceState, keyof WorkspaceServices>) {
  return {
    ...createWorkspaceSessionCommands(context),
    ...createWorkspaceSliceCommands(context),
    ...createWorkspaceToolCommands(context),
    ...createWorkspaceColorCommands(context),
    ...createWorkspaceViewSelectionCommands(context),
    ...createWorkspaceHistoryCommands(context),
    ...createWorkspaceTilemapCommands(context),
    ...createWorkspaceFreeTileCommands(context),
    ...createWorkspaceAnimationCommands(context),
    ...createWorkspaceLayerCommands(context),
    ...createWorkspaceClipboardCommands(context),
    ...createWorkspaceDocumentIoCommands(context),
    ...createWorkspaceRecoveryCommands(context),
    ...createWorkspaceUiCommands(context)
  }
}
