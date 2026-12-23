import { randomUUID } from 'node:crypto'
import { cacheLife } from 'next/cache'
import { PHASE_PRODUCTION_BUILD } from 'next/constants'

export function generateStaticParams() {
  return [{ slug: 'built' }]
}

async function generation(slug: string, build: boolean) {
  'use cache'
  cacheLife('hours')
  return {
    generation: randomUUID(),
    slug,
    phase: build ? 'build' : 'runtime',
  }
}

export async function GET(
  _request: Request,
  {
    params,
  }: {
    params: Promise<{ slug: string }>
  }
) {
  const { slug } = await params
  return Response.json(
    await generation(slug, process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD)
  )
}
