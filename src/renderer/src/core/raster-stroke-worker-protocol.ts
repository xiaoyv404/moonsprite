import type { BrushShape, InkMode } from '@shared/types-brush'
import type { SymmetryAxes, SymmetryCenter } from './symmetry'
import type { RgbaColor } from '@shared/types-color'
import type { SelectionRect } from '@shared/types-selection'
import type { PixelEditPoints } from './history'

export const RASTER_STROKE_TILE_SIZE = 64
export const RASTER_STROKE_TILE_BATCH = 8

export interface RasterStrokeConfig {
  width: number
  height: number
  size: number
  color: RgbaColor
  opacityScale: number
  inkMode: InkMode
  shape?: BrushShape
  angle?: number
  optimizedRotation?: boolean
  symmetryAxes?: SymmetryAxes
  symmetryCenter?: SymmetryCenter
  selection?: SelectionRect
  maskedSelection?: boolean
}

export interface RasterStrokePoint { x: number; y: number }
/** Tile origins and patch indices use the document coordinate system. */
export interface RasterStrokeTile extends SelectionRect { pixels: Uint32Array; selectionMask?: Uint8Array }

export type RasterStrokeWorkerRequest =
  | { type: 'begin'; config: RasterStrokeConfig; point: RasterStrokePoint }
  | { type: 'move'; points: RasterStrokePoint[] }
  | { type: 'finish' }
  | { type: 'cancel' }
  | { type: 'tiles'; tiles: RasterStrokeTile[] }
  | { type: 'patch-ack' }

export type RasterStrokeWorkerResponse =
  | { type: 'need-tiles'; rects: SelectionRect[] }
  | { type: 'patch'; points: PixelEditPoints; dirtyRect: SelectionRect }
  | { type: 'ready' }
  | { type: 'finished' }
  | { type: 'error'; message: string }

export interface RasterStrokeWorkerCommand { strokeId: number; request: RasterStrokeWorkerRequest }
export interface RasterStrokeWorkerReply { strokeId: number; response: RasterStrokeWorkerResponse }
