import { ImageResponse } from 'next/og'

export async function GET(request) {
  const img = new URL(request.url).searchParams.get('img')
  if (!img) {
    return Response.json({ error: 'missing img parameter' }, { status: 400 })
  }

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
        <img src={img} alt="" />
      </div>
    ),
    { width: 64, height: 64 }
  )
}
