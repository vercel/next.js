'use client'

export function EmptyBinaryClient({
  data,
  list,
}: {
  data: Uint8Array
  list: string[]
}) {
  return (
    <p id="empty-binary-result">
      {data.byteLength} bytes, {list.length} entries
    </p>
  )
}
