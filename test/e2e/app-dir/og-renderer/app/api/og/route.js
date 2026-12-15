import { ImageResponse } from 'next/og'

export async function GET(request) {
  const renderer = new URL(request.url).searchParams.get('renderer')

  return new ImageResponse(
    (
      <div
        style={{
          display: 'flex',
          width: '100%',
          height: '100%',
          background: 'white',
        }}
      >
        og-renderer
      </div>
    ),
    {
      width: 64,
      height: 64,
      ...(renderer ? { renderer } : {}),
    }
  )
}
