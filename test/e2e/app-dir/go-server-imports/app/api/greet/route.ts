import { NextResponse } from 'next/server'
import { Greet } from '../../../compute/compute.go'

export async function POST(request: Request) {
  const body = (await request.json()) as { name: string; delay?: number }
  const order: string[] = []
  const delay = body.delay ?? 0

  const timer =
    delay > 0
      ? new Promise<void>((resolve) =>
          setTimeout(() => {
            order.push('timer')
            resolve()
          }, 20)
        )
      : Promise.resolve()

  try {
    const [result] = await Promise.all([
      Greet({ name: body.name, delay }).then((r: unknown) => {
        order.push('go')
        return r
      }),
      timer,
    ])
    return NextResponse.json({ result, order })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 }
    )
  }
}
