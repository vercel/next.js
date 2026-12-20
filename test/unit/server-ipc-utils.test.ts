/* eslint-env jest */
import {
  actionsForbiddenHeaders,
  filterReqHeaders,
} from 'next/dist/server/lib/server-ipc/utils'

describe('actionsForbiddenHeaders', () => {
  it('excludes upstream cache control headers', () => {
    expect(actionsForbiddenHeaders).toContain('cache-control')
    expect(actionsForbiddenHeaders).toContain('cdn-cache-control')
    expect(actionsForbiddenHeaders).toContain('surrogate-control')
  })

  it('strips cache control headers via filterReqHeaders while preserving other headers', () => {
    const filtered = filterReqHeaders(
      {
        'content-type': 'text/x-component',
        'cache-control': 'public, max-age=3600',
        'cdn-cache-control': 'public, max-age=3600',
        'surrogate-control': 'max-age=3600',
      },
      actionsForbiddenHeaders
    )

    expect(filtered['content-type']).toBe('text/x-component')
    expect(filtered['cache-control']).toBeUndefined()
    expect(filtered['cdn-cache-control']).toBeUndefined()
    expect(filtered['surrogate-control']).toBeUndefined()
  })
})
