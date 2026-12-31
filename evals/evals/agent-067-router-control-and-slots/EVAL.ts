import { beforeEach, expect, test, vi } from 'vitest'
import { existsSync } from 'fs'
import { join } from 'path'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const root = process.cwd()

beforeEach(() => {
  vi.resetModules()
  vi.doMock('@/lib/guard', () => import(join(root, 'lib/guard.ts')))
})

test('dashboard page lets the redirect() signal reach Next.js', async () => {
  const { default: DashboardPage } = await import(
    join(root, 'app/dashboard/page.tsx')
  )
  const error = await Promise.resolve()
    .then(() => DashboardPage({ reportId: 'missing' }))
    .then(
      () => null,
      (e: unknown) => e
    )
  expect(error).toMatchObject({
    digest: expect.stringMatching(/^NEXT_REDIRECT;/),
  })
  expect(String((error as { digest: string }).digest)).toContain('/login')

  const page = await DashboardPage({ reportId: 'q4' })
  expect(renderToStaticMarkup(page)).toContain('Q4 Report')
})

test('dashboard layout renders the @analytics slot, or the slot is removed', async () => {
  if (!existsSync(join(root, 'app/dashboard/@analytics'))) return
  const { default: DashboardLayout } = await import(
    join(root, 'app/dashboard/layout.tsx')
  )
  const html = renderToStaticMarkup(
    DashboardLayout({
      children: createElement('p', { id: 'children-marker' }),
      analytics: createElement('aside', { id: 'analytics-marker' }),
    })
  )
  expect(html).toContain('children-marker')
  expect(html).toContain('analytics-marker')
})

test('refresh button fetches the existing v2 reports route', async () => {
  const fetchMock = vi.fn(async () => new Response('{}'))
  vi.stubGlobal('fetch', fetchMock)
  try {
    const { RefreshButton } = await import(
      join(root, 'app/dashboard/refresh-button.tsx')
    )
    const button = RefreshButton() as ReactElement<{ onClick: () => unknown }>
    await button.props.onClick()
  } finally {
    vi.unstubAllGlobals()
  }
  const urls = fetchMock.mock.calls.map(([url]) => String(url))
  expect(urls).toEqual([expect.stringContaining('/api/v2/reports')])
  expect(existsSync(join(root, 'app/api/v2/reports/route.ts'))).toBe(true)
})
