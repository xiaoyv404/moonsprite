import { expect, it, vi } from 'vitest'
import { createDocument, createLayer } from '@/core/document-model'
import { sessionFromDocument } from '@/store/workspace-session'
import { renderCanvasContent } from './canvas-render-content'

it.each(['single', 'hidden sibling', 'visible sibling', 'expired'] as const)('limits direct click feedback to the isolated content draw: %s', mode => {
  const document = createDocument('flash', 16, 16, 'rgba'), layer = document.layers[0]
  if (mode.includes('sibling')) {
    const other = createLayer('other', 16, 16, 'rgba'); other.visible = mode === 'visible sibling'; document.layers.push(other)
  }
  const stack: [string, number][] = [], ctx = { filter: 'none', globalAlpha: 1,
    save() { stack.push([this.filter, this.globalAlpha]) }, restore() { [this.filter, this.globalAlpha] = stack.pop()! } }
  const session = sessionFromDocument(document), direct = mode === 'single' || mode === 'hidden sibling'
  const flash = { layerId: layer.id, layerOffsetX: 0, layerOffsetY: 0, duration: 120, expiresAt: mode === 'expired' ? -1 : null, bounds: { x: 0, y: 0, width: 16, height: 16 } }
  const drawFlash = vi.fn(() => true), draw = vi.fn(() => {
    expect([ctx.filter, ctx.globalAlpha]).toEqual(direct ? ['saturate(0)', 0.5] : ['none', 1])
  })
  const result = renderCanvasContent({ currentSession: session, document, currentActiveLayer: layer, view: session.view, context: ctx,
    repeatCopies: [{ originX: 0, originY: 0, fromX: 0, fromY: 0, toX: 16, toY: 16 }], inputRef: { current: {} },
    textToolPreviewRef: { current: null }, freeTileInstanceFlashRef: { current: null }, moveLayerClickFlashEnabled: true, moveLayerClickFlashRef: { current: flash },
    compositeCacheRef: { current: { draw } }, clickFlashCacheRef: { current: { draw: drawFlash } }, clipCanvasCopy: () => expect([ctx.filter, ctx.globalAlpha]).toEqual(['none', 1])
  } as unknown as Parameters<typeof renderCanvasContent>[0])
  expect(draw).toHaveBeenCalledOnce(); expect(drawFlash).toHaveBeenCalledTimes(mode === 'visible sibling' ? 1 : 0)
  expect(result.paintedMoveLayerFlash).toBe(mode === 'expired' ? null : flash)
})
