'use client'

import { layoutShared } from '../../lib/layout-shared'
import { segmentLayoutShared } from '../../lib/segment-layout-shared'

export function SegmentLayoutClient() {
  return (
    <p id="segment-layout-values">
      {[layoutShared, segmentLayoutShared].join(',')}
    </p>
  )
}
