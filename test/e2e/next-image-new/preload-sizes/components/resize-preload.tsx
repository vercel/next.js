'use client'

import Image, { type ImageLoader } from 'next/image'
import { useState } from 'react'

const passthroughLoader: ImageLoader = ({ src, width }) => `${src}?w=${width}`
// Resolved against the page URL (`/<router>-resize-preload/<page>`), so
// `wide.png` loads `/<router>-resize-preload/wide.png`.
const documentRelativeLoader: ImageLoader = ({ src, width }) =>
  `${src.slice(1)}?w=${width}`

export default function ResizePreload({
  initialSizes,
  nextSizes,
  relativeLoader = false,
}: {
  initialSizes: string
  nextSizes: string
  relativeLoader?: boolean
}) {
  const [sizes, setSizes] = useState(initialSizes)
  const [src, setSrc] = useState('/wide.png')
  const [customLoader, setCustomLoader] = useState(false)
  const [loads, setLoads] = useState(0)

  return (
    <>
      <Image
        id="resize-preload"
        src={src}
        alt=""
        width={1000}
        height={500}
        sizes={sizes}
        loader={
          customLoader
            ? passthroughLoader
            : relativeLoader
              ? documentRelativeLoader
              : undefined
        }
        onLoad={() => setLoads((n) => n + 1)}
        preload
      />
      <p id="loads">{loads}</p>
      <button id="update-sizes" onClick={() => setSizes(nextSizes)}>
        Update sizes
      </button>
      <button id="replace-src" onClick={() => setSrc('/test.jpg')}>
        Replace src
      </button>
      <button id="change-loader" onClick={() => setCustomLoader(true)}>
        Change loader
      </button>
    </>
  )
}
