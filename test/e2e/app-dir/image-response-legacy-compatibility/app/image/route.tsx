import { ImageResponse } from 'next/og'

// The image's height is sized to its content: 100px with the legacy
// `display: 'flex'`, where the boxes are side by side, and 200px with the
// browser-like `display: 'browser'`, where they're stacked.
export function GET() {
  return new ImageResponse(
    <div style={{ width: 200, background: 'white' }}>
      <div style={{ width: 100, height: 100, background: 'red' }} />
      <div style={{ width: 100, height: 100, background: 'blue' }} />
    </div>,
    { width: 200, height: undefined }
  )
}
