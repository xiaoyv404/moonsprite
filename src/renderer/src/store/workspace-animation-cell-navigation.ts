import { ensureAnimationDocument, stepAnimationFrameId } from '@/core/animation'
import { animationLoopSectionAtFrame, stepAnimationLoopSectionFrameId } from '@/core/animation-loop-sections'
import { loadEditorPreferences } from '@/core/file-preferences'
import type { TimelineRowRef } from '@/core/animation-timeline-identity'
import type { DocumentSession } from './workspace-types'
import { animationLayerPanelSelectionRows } from './workspace-animation-selection'

/** Use panel selection order and canonical focus, including empty mask slots. */
export function animationCellNavigationRow(session: DocumentSession, axis: 'layer' | 'frame', delta: number): TimelineRowRef | null {
  const direction = Math.sign(delta)
  if (!direction) return null
  const row = session.timelineActiveContext.row ?? {
    kind: 'layer' as const, ownerKind: 'layer' as const, ownerId: session.document.activeLayerId
  }
  if (axis === 'frame') return row
  const rows = animationLayerPanelSelectionRows(session)
  let index = rows.findIndex(candidate => candidate.kind === row.kind && candidate.id === row.ownerId
    && (candidate.kind !== 'mask' || candidate.ownerKind === row.ownerKind))
  if (index < 0) index = rows.findIndex(candidate => candidate.kind === 'layer' && candidate.id === session.document.activeLayerId)
  if (index < 0) index = direction > 0 ? -1 : rows.length
  for (let next = index + direction; next >= 0 && next < rows.length; next += direction) {
    const target = rows[next]
    // Group summaries have no editable cel; their mask rows do.
    if (target.kind === 'group') continue
    return target.kind === 'mask'
      ? { kind: 'mask', ownerKind: target.ownerKind, ownerId: target.id }
      : { kind: 'layer', ownerKind: 'layer', ownerId: target.id }
  }
  return null
}

export function animationFrameForNavigation(session: DocumentSession, delta: number) {
  const timeline = (session.document.animation ?? ensureAnimationDocument(session.document))
  if (timeline.frames.length < 2 || Math.sign(delta) === 0) return
  const current = timeline.frames.findIndex((frame) => frame.id === timeline.activeFrameId)
  const direction = Math.sign(delta)
  const skipDisabledFrames = loadEditorPreferences().skipDisabledFrames
  // Manual arrow navigation follows the selected playback mode. A tag
  // constrains navigation to its loop section; all-frames and once use
  // the complete timeline so navigation can leave a section normally.
  const activeLoopSection = session.animationPlaybackMode === 'tag'
    ? animationLoopSectionAtFrame(timeline, timeline.activeFrameId)
    : null
  const loopSectionFrameId = activeLoopSection ? stepAnimationLoopSectionFrameId(timeline, activeLoopSection, timeline.activeFrameId, direction > 0 ? 1 : -1, skipDisabledFrames) : null
  const frameId = skipDisabledFrames ? (activeLoopSection ? loopSectionFrameId : stepAnimationFrameId(timeline, current < 0 ? '' : timeline.activeFrameId, direction > 0 ? 1 : -1)) : null
  const frame = skipDisabledFrames
    ? frameId
      ? timeline.frames.find((candidate) => candidate.id === frameId)
      : null
    : activeLoopSection
      ? timeline.frames.find((candidate) => candidate.id === (loopSectionFrameId ?? ''))
      : timeline.frames[current < 0 ? (direction > 0 ? 0 : timeline.frames.length - 1) : (current + direction + timeline.frames.length) % timeline.frames.length]
  return frame?.id === timeline.activeFrameId ? null : frame
}
