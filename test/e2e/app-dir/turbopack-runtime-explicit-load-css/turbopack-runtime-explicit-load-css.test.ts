import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Isolated fixture with zero statically imported CSS and no user-level
// `__turbopack_load_by_url__` (`L`) calls, verifying that an explicit
// `__turbopack_load__` (`l`) call retains the production CSS chunk loader.
// @force-gate turbopack
describe('turbopack-runtime-explicit-load-css', () => {
  const { next } = nextTestSetup({
    files: {
      'app/layout.tsx': `
        export default function RootLayout({ children }: { children: React.ReactNode }) {
          return (
            <html>
              <body>{children}</body>
            </html>
          )
        }
      `,
      'app/page.tsx': `
        import { ExplicitCssLoader } from './explicit-css-loader'
        export default function Page() {
          return <ExplicitCssLoader />
        }
      `,
      'app/explicit-css-loader.tsx': `
        'use client'
        import { useEffect, useState } from 'react'

        declare const __turbopack_load__: (chunkPath: string) => Promise<void>

        export function ExplicitCssLoader() {
          const [status, setStatus] = useState('pending')

          useEffect(() => {
            __turbopack_load__('manual.css')
              .then(() => setStatus('ok'))
              .catch((err) => setStatus('err:' + String(err)))
          }, [])

          return (
            <div id="explicit-load-css" className="explicit-load-blue">
              {status}
            </div>
          )
        }
      `,
    },
  })

  it('loads a stylesheet via explicit __turbopack_load__ without static CSS in the graph', async () => {
    const errors: string[] = []
    const browser = await next.browser('/', {
      async beforePageLoad(page) {
        page.on('pageerror', (err) => errors.push(err.message))
        await page.route('**/_next/manual.css*', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'text/css',
            body: '.explicit-load-blue { color: rgb(0, 0, 255); }',
          })
        )
      },
    })

    await retry(async () => {
      expect(await browser.elementByCss('#explicit-load-css').text()).toBe('ok')
      expect(
        await browser.eval(
          `getComputedStyle(document.querySelector('#explicit-load-css')).color`
        )
      ).toBe('rgb(0, 0, 255)')
    })

    expect(errors).toEqual([])
  })
})
