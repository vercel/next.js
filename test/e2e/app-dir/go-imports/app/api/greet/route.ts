import {
  Describe,
  Explode,
  Greet,
  PayloadSize,
  Refuse,
} from '../../../greet/greet.go'

export async function GET(request: Request) {
  switch (new URL(request.url).searchParams.get('call')) {
    case 'panic':
      return new Response(await Explode('the gopher tripped'))
    case 'error':
      return new Response(await Refuse('not today'))
    case 'caller-error':
      return new Response(await Greet())
    default:
      return Response.json(await Describe('Andrew'))
  }
}

export async function POST(request: Request) {
  const { payload } = (await request.json()) as { payload: string }
  const size = await PayloadSize(payload)
  return Response.json({ size })
}
