import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Exercises capability-gated production browser runtime helpers (explicit CSS URL
// loading via `__turbopack_load_by_url__` with zero statically imported CSS, dynamic
// CommonJS `export *`, `require.context`, `new URL(..., import.meta.url)`, and Web Workers).
// @force-gate turbopack
describe('turbopack-runtime-capabilities', () => {
  const { next } = nextTestSetup({
    files: {
      'public/dynamic-url.css': `
        .url-loaded-green {
          color: rgb(0, 128, 0);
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
        import { RuntimeMatrix } from './runtime-matrix'
        export default function Page() {
          return <RuntimeMatrix />
        }
      `,
      'app/dynamic-cjs.js': `
        const key = 'dyn' + 'Key'
        module.exports[key] = 'dyn-export-ok'
      `,
      'app/reexport-dynamic.js': `
        export * from './dynamic-cjs'
      `,
      'app/ctx/a.js': `
        module.exports = 'ctx-a-ok'
      `,
      'app/asset.txt': `asset-url-ok`,
      'app/echo.worker.js': `
        self.onmessage = (event) => {
          self.postMessage('worker:' + event.data)
        }
      `,
      'app/runtime-matrix.tsx': `
        'use client'
        import { useEffect, useState } from 'react'
        import * as dynNs from './reexport-dynamic'

        declare const __turbopack_load_by_url__: (url: string) => Promise<void>
        declare const require: {
          context: (dir: string, recursive: boolean, regExp: RegExp) => (id: string) => string
        }

        const ctx = require.context('./ctx', false, /\\.js$/)

        export function RuntimeMatrix() {
          const [cssLoaded, setCssLoaded] = useState('pending')
          const [assetText, setAssetText] = useState('pending')
          const [workerReply, setWorkerReply] = useState('pending')

          useEffect(() => {
            __turbopack_load_by_url__('/dynamic-url.css')
              .then(() => setCssLoaded('ok'))
              .catch((err) => setCssLoaded('err:' + String(err)))

            const assetUrl = new URL('./asset.txt', import.meta.url)
            fetch(assetUrl)
              .then((r) => r.text())
              .then((t) => setAssetText(t.trim()))
              .catch((err) => setAssetText('err:' + String(err)))

            const worker = new Worker(new URL('./echo.worker.js', import.meta.url))
            worker.onmessage = (e) => {
              setWorkerReply(String(e.data))
              worker.terminate()
            }
            worker.onerror = (e) => {
              setWorkerReply('err:' + e.message)
              worker.terminate()
            }
            worker.postMessage('pong')
          }, [])

          return (
            <div>
              <span id="cap-dyn-export">{(dynNs as Record<string, string>).dynKey}</span>
              <span id="cap-ctx">{ctx('./a.js')}</span>
              <span id="cap-url">{assetText}</span>
              <span id="cap-worker">{workerReply}</span>
              <span id="cap-css-url" className="url-loaded-green">{cssLoaded}</span>
            </div>
          )
        }
      `,
    },
  })

  it('retains required production browser runtime helpers across all capability paths', async () => {
    const errors: string[] = []
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('pageerror', (err) => errors.push(err.message))
      },
    })

    await retry(async () => {
      expect(await browser.elementByCss('#cap-dyn-export').text()).toBe(
        'dyn-export-ok'
      )
      expect(await browser.elementByCss('#cap-ctx').text()).toBe('ctx-a-ok')
      expect(await browser.elementByCss('#cap-url').text()).toBe('asset-url-ok')
      expect(await browser.elementByCss('#cap-worker').text()).toBe(
        'worker:pong'
      )
      expect(await browser.elementByCss('#cap-css-url').text()).toBe('ok')
      expect(
        await browser.eval(
          `getComputedStyle(document.querySelector('#cap-css-url')).color`
        )
      ).toBe('rgb(0, 128, 0)')
    })

    expect(errors).toEqual([])
  })
})
