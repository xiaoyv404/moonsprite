import type { SpriteDocument } from '@shared/types-document'
import type { RgbaLayer } from '@shared/types-layer'
import type { SelectionRect } from '@shared/types-selection'
import type { DocumentSession } from '@/store/workspace-types'
import type { StrokeGeometry } from './canvas-raster-stroke-diagnostics'
import type { StrokePreferences } from './canvas-stroke-brush'
import type { CanvasDragState, CanvasPoint, PointerClientPoint } from '@/core/canvas-input'
import type { PixelEditPoints } from '@/core/history'

const settings = ['tool', 'brushSize', 'brushAngle', 'brushShape', 'brushDynamics', 'brushOpacity', 'brushTexture', 'brushTextureScale',
  'brushImage', 'brushImageSettings', 'brushDither', 'brushPaintMode', 'perfectPixels', 'inkMode', 'primaryColor', 'secondaryColor',
  'proceduralAntialias', 'proceduralAntialiasStrength', 'fillKind', 'symmetryCenter', 'symmetryAxes'] as const
export function generalRasterSettings(session: DocumentSession) {
  const picked = Object.fromEntries(settings.map(key => [key, session[key]])) as Pick<DocumentSession, typeof settings[number]>
  const { grid, showGrid, isoViewEnabled, tileRepeatMode } = session.view
  const selection = session.selection && { ...session.selection, mask: undefined }
  return { ...picked, view: { grid, showGrid, isoViewEnabled, tileRepeatMode }, selection }
}
export type GeneralRasterSettings = ReturnType<typeof generalRasterSettings>
export type LayerGeometry = Pick<RgbaLayer, 'width' | 'height' | 'offsetX' | 'offsetY'>
export const layerGeometry = ({ width, height, offsetX, offsetY }: LayerGeometry): LayerGeometry => ({ width, height, offsetX, offsetY })
export interface GeneralStrokeStart {
  document: Pick<SpriteDocument, 'id' | 'width' | 'height' | 'pixelFormat'>
  layer: LayerGeometry & { id: string; origin: CanvasPoint }
  settings: GeneralRasterSettings
  maskLength: number
  preferences: StrokePreferences
  drag: CanvasDragState
}
export interface GeneralStrokeMove {
  pointerType: string
  samples: { sample: PointerClientPoint; points: ReturnType<StrokeGeometry['documentPointsAt']> }[]
}
export type GeneralStrokeRequest =
  | { type: 'prepare'; start: GeneralStrokeStart; reuse: boolean }
  | { type: 'pixels' | 'selection'; offset: number; words: Uint32Array | Uint8Array }
  | { type: 'start' | 'finish' | 'ack' }
  | { type: 'move'; move: GeneralStrokeMove }
export type GeneralStrokeReply =
  | { type: 'expanded'; geometry: LayerGeometry; origin: CanvasPoint; pixels: Uint8ClampedArray }
  | { type: 'patch'; points: PixelEditPoints; rect: SelectionRect }
  | { type: 'patch-batch'; patches: { points: PixelEditPoints; rect: SelectionRect }[] }
  | { type: 'slice' }
  | { type: 'ready'; last: CanvasPoint; moved?: boolean; pathEnd?: NonNullable<CanvasDragState['path']>[number] }
  | { type: 'finished'; unchanged?: boolean }
  | { type: 'error'; message: string }
