import {
  computeSegmentPrefetchHints,
  getMissingPrefetchHintPolicy,
} from './create-transport-tree-from-loader-tree'
import { PrefetchHint } from '../../shared/lib/app-router-types'
import { NOT_FOUND_SEGMENT_KEY } from '../../shared/lib/segment'
import type { LoaderTree } from '../lib/app-dir-module'

const noopModule = async () => ({})

function createNotFoundSegmentLoaderTree(pagePath: string): LoaderTree {
  return [
    NOT_FOUND_SEGMENT_KEY,
    {
      children: [
        '__PAGE__',
        {},
        {
          page: [noopModule, pagePath],
        },
        null,
      ],
    },
    {},
    null,
  ]
}

describe('getMissingPrefetchHintPolicy', () => {
  it('marks missing build-time hints as stale', () => {
    expect(getMissingPrefetchHintPolicy(true, true, false)).toBe('mark-stale')
  })

  it('gives the build-time policy precedence over runtime fallbacks', () => {
    expect(getMissingPrefetchHintPolicy(true, false, true)).toBe('mark-stale')
  })

  it('disables prefetching for runtime prerenders', () => {
    expect(getMissingPrefetchHintPolicy(false, true, false)).toBe(
      'disable-prefetching'
    )
  })

  it('disables prefetching for dynamic Cache Components routes', () => {
    expect(getMissingPrefetchHintPolicy(false, false, true)).toBe(
      'disable-prefetching'
    )
  })

  it('does not apply a fallback to dynamic routes without Cache Components', () => {
    expect(getMissingPrefetchHintPolicy(false, false, false)).toBe('none')
  })
})

describe('computeSegmentPrefetchHints', () => {
  it('does not set IsGlobalNotFound on regular app/not-found routes', async () => {
    const appNotFoundHints = await computeSegmentPrefetchHints(
      createNotFoundSegmentLoaderTree('/app/not-found.tsx'),
      null,
      false,
      'none',
      false,
      false,
      undefined
    )
    expect(appNotFoundHints & PrefetchHint.IsGlobalNotFound).toBe(0)

    const builtinNotFoundHints = await computeSegmentPrefetchHints(
      createNotFoundSegmentLoaderTree(
        'next/dist/client/components/builtin/not-found.js'
      ),
      null,
      false,
      'none',
      false,
      false,
      undefined
    )
    expect(builtinNotFoundHints & PrefetchHint.IsGlobalNotFound).toBe(0)
  })

  it('sets IsGlobalNotFound on /_not-found when backed by builtin/empty-stub', async () => {
    const paths = [
      'next/dist/client/components/builtin/empty-stub.js',
      '/project/node_modules/next/dist/client/components/builtin/empty-stub.js',
      'C:\\project\\node_modules\\next\\dist\\client\\components\\builtin\\empty-stub.js',
    ]

    for (const pagePath of paths) {
      const hints = await computeSegmentPrefetchHints(
        createNotFoundSegmentLoaderTree(pagePath),
        null,
        false,
        'none',
        false,
        false,
        undefined
      )
      expect(hints & PrefetchHint.IsGlobalNotFound).toBe(
        PrefetchHint.IsGlobalNotFound
      )
    }
  })

  it('does not set IsGlobalNotFound on regular pages', async () => {
    const pageLoaderTree: LoaderTree = [
      '__PAGE__',
      {},
      { page: [noopModule, '/app/page.tsx'] },
      null,
    ]
    const hints = await computeSegmentPrefetchHints(
      pageLoaderTree,
      null,
      false,
      'none',
      false,
      false,
      undefined
    )
    expect(hints & PrefetchHint.IsGlobalNotFound).toBe(0)
  })
})
