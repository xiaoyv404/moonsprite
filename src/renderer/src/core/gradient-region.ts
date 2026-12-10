import type { SpriteDocument } from '@shared/types-document'
import type { RasterLayer } from '@shared/types-layer'
import type { CanvasPoint } from './canvas-input-contracts'
import { gradientRegionSelection } from './gradient'
import { createCompositePointSampler } from './document-composite'

export interface GradientRegionOptions {
  gradientTolerance: number
  gradientContiguous: boolean
  fillReference: import('@shared/types-brush').FillReference
  fillConnectivity: 4 | 8
}
export const computeGradientRegion = (document: SpriteDocument, layer: RasterLayer, seed: CanvasPoint, options: GradientRegionOptions) =>
  gradientRegionSelection(document, layer, seed, options.gradientTolerance, options.gradientContiguous, {
    sourceColorAt: options.fillReference === 'visible-layers' ? createCompositePointSampler(document) : undefined,
    connectivity: options.fillConnectivity
  })
