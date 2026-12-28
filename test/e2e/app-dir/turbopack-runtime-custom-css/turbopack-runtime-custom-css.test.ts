import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Uses Turbopack-specific `turbopack.rules` to treat `*.styles` as CSS.
// @force-gate turbopack
describe('turbopack-runtime-custom-css', () => {
  const { next } = nextTestSetup({
    files: {
      'next.config.js': `
        module.exports = {
          turbopack: {
            rules: {
              '*.styles': {
                type: 'css',
              },
            },
          },
        }
      `,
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
        import { Loader } from './loader'
        export default function Page() {
          return <Loader />
        }
      `,
      'app/loader.tsx': `
        'use client'
        import { useEffect, useState } from 'react'

        export function Loader() {
          const [Comp, setComp] = useState<React.ComponentType | null>(null)
          useEffect(() => {
            import('./lazy-styled').then((m) => setComp(() => m.LazyStyled))
          }, [])
          return <div id="root">{Comp ? <Comp /> : 'loading'}</div>
        }
      `,
      'app/lazy-styled.tsx': `
        'use client'
        import './lazy.styles'
        export function LazyStyled() {
          return <p id="lazy-styled" className="custom-ext-red">styled-ok</p>
        }
      `,
      'styles.d.ts': `
        declare module '*.styles'
      `,
      'app/lazy.styles': `
        .custom-ext-red {
          color: rgb(255, 0, 0);
        }
      `,
    },
  })

  it('loads dynamically imported stylesheets with custom extensions without .css files', async () => {
    const errors: string[] = []
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('pageerror', (err) => errors.push(err.message))
      },
    })

    await retry(async () => {
      expect(await browser.elementByCss('#lazy-styled').text()).toBe(
        'styled-ok'
      )
      expect(
        await browser.eval(
          `getComputedStyle(document.querySelector('#lazy-styled')).color`
        )
      ).toBe('rgb(255, 0, 0)')
    })

    expect(errors).toEqual([])
  })
})
