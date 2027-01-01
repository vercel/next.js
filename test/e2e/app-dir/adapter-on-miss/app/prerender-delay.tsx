import { setTimeout } from 'node:timers/promises'
import { cacheLife } from 'next/cache'
import { PHASE_PRODUCTION_BUILD } from 'next/constants'
import { workUnitAsyncStorage } from 'next/dist/server/app-render/work-unit-async-storage.external'

async function delay(_path: string, _deployment: string | undefined) {
  'use cache'
  cacheLife('hours')
  // A cached delay keeps the prerender pending without creating a dynamic hole.
  await setTimeout(Number(process.env.PRERENDER_DELAY_MS))
}

export async function PrerenderDelay({ path }: { path: string }) {
  if (
    workUnitAsyncStorage.getStore()?.type === 'prerender' &&
    process.env.NEXT_PHASE !== PHASE_PRODUCTION_BUILD
  ) {
    // Isolate cached delays by route and deployment so each tested miss starts
    // with a pending prerender. Builds and dynamic responses need not wait.
    await delay(path, process.env.VERCEL_DEPLOYMENT_ID)
  }
  return null
}
