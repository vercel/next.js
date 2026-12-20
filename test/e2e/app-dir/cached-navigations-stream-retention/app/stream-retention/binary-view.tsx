'use client'

export function BinaryView({
  marker,
  data,
}: {
  marker: string
  data: Uint8Array
}) {
  return (
    <p id="early-binary" data-marker={marker} data-len={data.byteLength}>
      binary:{marker}:{data.byteLength}
    </p>
  )
}
