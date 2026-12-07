import type { Metadata } from 'next'
import { cookies } from 'next/headers'
import { notFound } from 'next/navigation'

const MARKETS = ['de', 'no']

async function getPageContent(market: string) {
  'use cache'
  return { title: `ppr-root-param-html-bot-resume ${market}` }
}

// Only a placeholder is prerendered, so every real market is served from a
// shell generated at runtime.
export async function generateStaticParams() {
  return [{ market: '__notFound__' }]
}

// Metadata that depends on request data stays postponed in the shell.
export async function generateMetadata({
  params,
}: {
  params: Promise<{ market: string }>
}): Promise<Metadata> {
  const { market } = await params
  await cookies()
  return { title: (await getPageContent(market)).title }
}

export default async function Page({
  params,
}: {
  params: Promise<{ market: string }>
}) {
  const { market } = await params
  if (!MARKETS.includes(market)) notFound()
  return <h1 id="market">{`market ${market}`}</h1>
}
