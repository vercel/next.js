import React from 'react'
import Image from 'next/image'

// 8x5 pixels. The left half is red and the right half is transparent.
const props = {
  alt: '',
  src: '/wide.png',
  placeholder: 'blur',
  blurDataURL:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAFCAMAAABPT11nAAAABlBMVEVMaXH/AAAkxJXwAAAAAXRSTlMAQObYZgAAAAlwSFlzAAAD6AAAA+gBtXtSawAAABFJREFUCJljYGRkZGQAASIYAAIXABVXNHsNAAAAAElFTkSuQmCC',
}

export default function Page() {
  return (
    <div style={{ position: 'relative' }}>
      <Image {...props} id="size" width={320} height={200} />
      <Image {...props} id="cover" fill style={{ objectFit: 'cover' }} />
      <Image {...props} id="fill" fill style={{ objectFit: 'fill' }} />
    </div>
  )
}
