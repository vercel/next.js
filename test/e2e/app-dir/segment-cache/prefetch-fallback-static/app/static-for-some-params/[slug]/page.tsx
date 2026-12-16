import { navigation } from 'next/cache'
import { cookies } from 'next/headers'
import { Suspense } from 'react'

export async function generateStaticParams() {
  return [{ slug: 'no-cookies' }, { slug: 'yes-cookies' }]
}

function shouldUseRuntimeDataForSlug(slug: string) {
  return !slug.includes('no-cookies')
}

export default function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  return (
    <main>
      <p>This page only accesses runtime data for some param values.</p>
      <Suspense fallback={<div>Loading param content...</div>}>
        <ParamsDependent params={params} />
      </Suspense>
    </main>
  )
}

async function ParamsDependent({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  console.log(`rendering page for slug ${slug}`)
  if (
    process.env.NEXT_TEST_MODE !== 'start' &&
    slug.includes('not-prerendered')
  ) {
    // Deployments don't use the fixture's local ISR cache handler.
    await cachedDelay(500, slug)
  }
  return (
    <div>
      <div id="param-value">{`Slug: ${slug}`}</div>
      <ConditionalCookiesUse slug={slug} />
      <NavigationContent slug={slug} />
    </div>
  )
}

async function cachedDelay(durationMs: number, key: string) {
  'use cache'
  await new Promise((resolve) => setTimeout(resolve, durationMs))
  return key
}

async function ConditionalCookiesUse({ slug }: { slug: string }) {
  const shouldUseRuntimeData = shouldUseRuntimeDataForSlug(slug)
  if (shouldUseRuntimeData) {
    await cookies()
  }
  return (
    <div>{`Runtime data accessed on ${slug}: ${shouldUseRuntimeData}'`}</div>
  )
}

async function NavigationContent({ slug }: { slug: string }) {
  await navigation()
  return <div>{`Navigation content on ${slug}`}</div>
}
