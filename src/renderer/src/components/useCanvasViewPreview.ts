import { useEffect, useRef } from 'react'
import type { ViewState } from '@shared/types-view'
import { useWorkspace } from '@/store/workspace'
import { notifyViewPreview, registerViewPreviewFlusher } from '@/core/view-preview-lifecycle'

interface CanvasViewPreviewOptions {
  documentId: string
  sessionView: ViewState
  activeViewDrag: boolean
  scheduleDraw: () => void
  onZoomChange?: () => void
}

export function useCanvasViewPreview({ documentId, sessionView, activeViewDrag, scheduleDraw, onZoomChange }: CanvasViewPreviewOptions) {
  const pendingViewRef = useRef<Partial<ViewState> | null>(null)
  const liveViewRef = useRef(sessionView)
  const viewFrameRef = useRef<number | null>(null)
  const zoomPreviewStartRef = useRef<ViewState | null>(null)
  const zoomCommitTimerRef = useRef<number | null>(null)
  const panPreviewFrameRef = useRef<number | null>(null)
  const flushPreviewRef = useRef<() => void>(() => {})

  if (!activeViewDrag) liveViewRef.current = { ...sessionView, ...pendingViewRef.current }

  const finishZoomPreview = (): ViewState => {
    const view = { ...liveViewRef.current }
    if (!zoomPreviewStartRef.current) return view
    if (viewFrameRef.current !== null) window.cancelAnimationFrame(viewFrameRef.current)
    if (zoomCommitTimerRef.current !== null) window.clearTimeout(zoomCommitTimerRef.current)
    viewFrameRef.current = null
    zoomCommitTimerRef.current = null
    zoomPreviewStartRef.current = null
    liveViewRef.current = view
    useWorkspace.getState().setViewForDocument(documentId, { zoom: view.zoom, panX: view.panX, panY: view.panY })
    pendingViewRef.current = null
    // Even if the last preview was painted, replace its fast sampling with
    // the final aligned frame. Share pending content/animation draw requests.
    scheduleDraw()
    return view
  }

  const scheduleZoomPreview = (next: ViewState): void => {
    if (!zoomPreviewStartRef.current) zoomPreviewStartRef.current = { ...liveViewRef.current }
    const zoomChanged = liveViewRef.current.zoom !== next.zoom
    liveViewRef.current = next
    pendingViewRef.current = next
    if (zoomChanged) onZoomChange?.()
    // Navigation and content updates must use the same canvas RAF. This RAF
    // below only publishes the view to auxiliary consumers, never paints.
    scheduleDraw()
    if (viewFrameRef.current === null) {
      viewFrameRef.current = window.requestAnimationFrame(() => {
        viewFrameRef.current = null
        if (!zoomPreviewStartRef.current) return
        notifyViewPreview(documentId, liveViewRef.current)
      })
    }
    if (zoomCommitTimerRef.current !== null) window.clearTimeout(zoomCommitTimerRef.current)
    zoomCommitTimerRef.current = window.setTimeout(finishZoomPreview, 120)
  }

  const cancelPanNotification = (): void => {
    if (panPreviewFrameRef.current !== null) window.cancelAnimationFrame(panPreviewFrameRef.current)
    panPreviewFrameRef.current = null
  }

  const beginPanPreview = (): void => {
    if (zoomPreviewStartRef.current) finishZoomPreview()
    cancelPanNotification()
  }

  const schedulePanPreview = (panX: number, panY: number): void => {
    liveViewRef.current = { ...liveViewRef.current, panX, panY }
    pendingViewRef.current = { ...liveViewRef.current }
    // Frame changes and navigation share the CanvasStage scheduler. Using a
    // second draw request here can render the same expensive animation frame
    // twice in one display interval when its playback timer fires mid-pan.
    scheduleDraw()
    if (panPreviewFrameRef.current !== null) return
    panPreviewFrameRef.current = window.requestAnimationFrame(() => {
      panPreviewFrameRef.current = null
      notifyViewPreview(documentId, liveViewRef.current)
    })
  }

  const finishPanPreview = (): ViewState => {
    const view = { ...liveViewRef.current }
    cancelPanNotification()
    useWorkspace.getState().setViewForDocument(documentId, { panX: view.panX, panY: view.panY })
    pendingViewRef.current = null
    return view
  }

  flushPreviewRef.current = () => {
    if (zoomPreviewStartRef.current) finishZoomPreview()
    else if (pendingViewRef.current) finishPanPreview()
  }

  const cancelViewPreviews = (): void => {
    if (viewFrameRef.current !== null) window.cancelAnimationFrame(viewFrameRef.current)
    if (zoomCommitTimerRef.current !== null) window.clearTimeout(zoomCommitTimerRef.current)
    cancelPanNotification()
    viewFrameRef.current = null
    zoomCommitTimerRef.current = null
    zoomPreviewStartRef.current = null
    pendingViewRef.current = null
  }

  useEffect(() => {
    const unregister = registerViewPreviewFlusher(documentId, () => flushPreviewRef.current())
    return () => {
      unregister()
      cancelViewPreviews()
    }
  // The refs owned by this hook survive ordinary redraws. Only a document
  // switch or unmount may discard its pending view preview.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentId])

  return {
    pendingViewRef,
    liveViewRef,
    zoomPreviewStartRef,
    finishZoomPreview,
    scheduleZoomPreview,
    beginPanPreview,
    schedulePanPreview,
    finishPanPreview
  }
}
