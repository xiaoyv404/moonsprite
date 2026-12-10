import { pendingRasterEditsDone } from '@/core/pending-solid-fill'
import { loadEditorPreferences } from '@/core/file-preferences'
import { beginRuntimeDiagnosticOperation, runtimeDiagnosticsActive } from '@/core/runtime-diagnostics'
import type { WorkspaceRecoveryCommands } from './workspace-state'
import type { WorkspaceCommandContext } from './workspace-command-context'

import { tr } from './workspace-translation'

export function createWorkspaceRecoveryCommands({ get, set , services: { recoveryService } }: WorkspaceCommandContext<'addSession' | 'flushRecordings', 'recoveryService'>): WorkspaceRecoveryCommands {
  return {
    async restoreRecoveries() {
      try {
        const recoveries = await recoveryService.list(window.moonSprite, loadEditorPreferences().recoveryRetentionDays)
        set({ recoveryRecords: recoveries })
      } catch {
        set({ recoveryRecords: [], message: tr('workspace.recovery.readError') })
      }
    },

    async restoreRecovery(id) {
      const record = get().recoveryRecords.find((item) => item.id === id)
      if (!record) return false
      try {
        const document = await recoveryService.restore(window.moonSprite, record)
        get().addSession(document, { recoveryOriginId: record.id })
        set({ message: tr('workspace.recovery.restored', { name: record.name }) })
        return true
      } catch {
        set({ message: tr('workspace.recovery.restoreError', { name: record.name }) })
        return false
      }
    },

    async autosaveDirty() {
      const diagnostic = runtimeDiagnosticsActive() ? beginRuntimeDiagnosticOperation('recovery.cycle') : null
      const dirty = get().sessions
        .filter((session) => session.document.dirty && !session.recoverySuppressed)
      diagnostic?.mark('selected', { documents: dirty.length })
      let flushFailed = false
      // Recovery serializes `document.timelapse.snapshots` directly. Landing the
      // encodes that are already in flight keeps the archive from silently missing
      // the most recent frames when the process dies before the next cycle.
      try { await get().flushRecordings(dirty) } catch (error) {
        flushFailed = true
        // Preserve the drawing and completed frames even if a pending recording
        // cannot encode. The retained failure still blocks save/close success.
        console.error('MoonSprite recording flush before recovery failed', error)
        set({ message: error instanceof Error ? error.message : String(error) })
      }
      diagnostic?.mark('recording-flush-complete', { failed: flushFailed })
      try {
        // An in-flight stroke may have displayed partial pixels before publishing
        // its revision. Pick up that document after commit in the next cycle.
        const settled = dirty.filter(session => !pendingRasterEditsDone(session.document.id))
        await recoveryService.autosave(window.moonSprite, settled.map((session) => ({
          id: session.recoveryOriginId ?? session.document.id,
          document: session.document,
          revision: session.revision,
          contentRevision: session.contentRevision,
          currentRevisions: () => {
            const current = get().sessions.find(item => item.document === session.document)
            return { revision: current?.revision, contentRevision: current?.contentRevision }
          }
        })))
        diagnostic?.finish(flushFailed ? 'error' : 'ok')
      } catch (error) {
        diagnostic?.finish('error')
        console.error('MoonSprite recovery autosave failed', error)
        set({ message: tr('workspace.recovery.autosaveError') })
      }
    },

    async discardRecovery(id) {
      const session = get().sessions.find((item) => item.document.id === id || item.recoveryOriginId === id)
      if (session) {
        session.recoverySuppressed = true
        set({ sessions: [...get().sessions] })
      }
      try {
        await recoveryService.discard(window.moonSprite, id)
        set((state) => {
          const recoveredSession = state.sessions.find((item) => item.recoveryOriginId === id)
          if (recoveredSession) recoveredSession.recoveryOriginId = null
          return {
            recoveryRecords: state.recoveryRecords.filter((item) => item.id !== id),
            ...(recoveredSession ? { sessions: [...state.sessions] } : {})
          }
        })
      } catch (error) {
        console.error('MoonSprite recovery discard failed', error)
        set({ message: tr('workspace.recovery.discardError') })
      }
    }
  }
}
