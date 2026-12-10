import { createWorkspaceServices } from './workspace-services'
import { createWorkspaceRecording } from './workspace-recording'
import { create } from 'zustand'
import type { DocumentSession } from './workspace-types'
import { loadColorRolePreferences } from '@/core/color-role-preferences'
import { touchMetadata } from './workspace-session'
import type { WorkspaceState } from './workspace-state'
import { createWorkspaceCommands } from './workspace-command-factory'
import { registerDocumentCommandFactory } from './workspace-document-commands'

export type { ExportOptions, SaveAsOptions } from './document-file-service'
export type { SpriteSheetExportOptions } from '@/core/sprite-sheet'
export type { AdjustmentSnapshot, AnimationPlaybackMode, AppDialog, CanvasResizePreview, DialogChoice, DocumentSession, FloatingPaste, OutlinePreview, SelectionPivot } from './workspace-types'
export type { LayerPropertyField, LayerPropertyTarget, LayerPropertyValues } from './workspace-layer-properties'
export type { LayerMoveDuplicateResult, LayerMoveState } from './workspace-layer-move'
export type { AntiAliasPreview, ColorReplacementPreview, ColorReplacementTarget, FreeTileInstancePropertyChanges, FreeTileLayerOptions, TextCelPreview, TextLayerDraftTarget, TilemapLayerOptions, WorkspaceState } from './workspace-state'
export type { AnimationSelectionNormalizationOptions } from './workspace-animation-selection'
export { normalizeAnimationSelection } from './workspace-animation-selection'

const initialColorRoles = loadColorRolePreferences()

export const useWorkspace = create<WorkspaceState>((set, get) => {
  const recording = createWorkspaceRecording((document) => {
    const sessions = get().sessions
    const session = sessions.find((candidate) => candidate.document === document)
    if (!session) return
    touchMetadata(session)
    session.revision += 1
    set({ sessions: [...sessions] })
  }, message => set({ message }))
  const context = { get, set, recording, services: createWorkspaceServices() }
  const byDocument = new WeakMap<DocumentSession['document'], () => WorkspaceState>()
  registerDocumentCommandFactory(id => {
    const document = get().sessions.find(item => item.document.id === id)?.document
    if (!document) throw new Error('Document closed before canvas input was applied')
    const cached = byDocument.get(document)
    if (cached) return cached()
    let previous: WorkspaceState | undefined
    let scoped: WorkspaceState
    const read = (): WorkspaceState => {
      const live = get()
      if (live !== previous) {
        scoped = { ...live, ...commands, activeId: id }
        previous = live
      }
      return scoped
    }
    const commands = createWorkspaceCommands({ ...context, get: read, set(update) {
      const result = typeof update === 'function' ? update(read()) : update
      // Canvas commands publish source document changes without switching tabs.
      const { activeId: _requestedId, ...changes } = result
      set(changes)
    } })
    byDocument.set(document, read)
    return read()
  })
  return {
    sessions: [],
    activeId: null,
    sharedPrimaryColor: { ...initialColorRoles.primary },
    sharedSecondaryColor: { ...initialColorRoles.secondary },
    layerStyleClipboard: null,
    message: null,
    saveProgress: null,
    dialog: null,
    recoveryRecords: [],
    ...createWorkspaceCommands(context)
  }
})
