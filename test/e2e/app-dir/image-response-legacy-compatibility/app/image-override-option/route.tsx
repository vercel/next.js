import { ImageResponse } from 'next/og'

export function GET() {
  return new ImageResponse(
    <div style={{ width: 200, background: 'white' }}>
      <div style={{ width: 100, height: 100, background: 'red' }} />
      <div style={{ width: 100, height: 100, background: 'blue' }} />
    </div>,
    {
      width: 200,
      height: undefined,
      experimental: {
        imageResponse: { display: 'browser' },
      },
    }
  )
}
