import fs from 'fs'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'

describe('experimental.flightTee empty-shell PPR', () => {
  const { next, isTurbopack, isNextStart, isNextDeploy } = nextTestSetup({
    files: {
      'next.config.ts': `
        import type { NextConfig } from 'next'

        const nextConfig: NextConfig = {
          cacheComponents: true,
          partialPrefetching: true,
          experimental: {
            flightTee: true,
          },
        }

        export default nextConfig
      `,
      'instrumentation.ts': fs.readFileSync(
        path.join(__dirname, 'instrumentation.ts'),
        'utf8'
      ),
      'app/layout.tsx': `
        import type { ReactNode } from 'react'

        export default function Root({ children }: { children: ReactNode }) {
          return (
            <html>
              <body>{children}</body>
            </html>
          )
        }
      `,
      'app/empty-shell/page.tsx': `
        import { connection } from 'next/server'

        export const instant = false

        export default async function EmptyShellPage() {
          await connection()
          return <p id="empty-shell-content">empty-shell-via-tee</p>
        }
      `,
      'app/api/probe/route.ts': fs.readFileSync(
        path.join(__dirname, 'app/api/probe/route.ts'),
        'utf8'
      ),
    },
    env: {
      TEST_FLIGHT_TEE_PROBE: '1',
    },
  })

  it('renders an empty-shell PPR route cleanly', async () => {
    const res = await next.fetch('/empty-shell')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('empty-shell-via-tee')
  })

  if (!isNextDeploy) {
    it('executes createTee and createFromTee on empty-shell PPR resumes on Turbopack and falls back on Webpack', async () => {
      if (isNextStart) {
        const meta = JSON.parse(
          await next.readFile('.next/server/app/empty-shell.meta')
        )
        // Serialized DynamicHTMLPostponedState encodes `<len>:<fallback>[0,...]`
        // where `0` is `DynamicHTMLPreludeState.Empty`.
        expect(typeof meta.postponed).toBe('string')
        const colonIdx = meta.postponed.indexOf(':')
        const postponedLen = Number(meta.postponed.slice(0, colonIdx))
        const postponedJson = meta.postponed.slice(
          colonIdx + 1,
          colonIdx + 1 + postponedLen
        )
        const arrayStart = postponedJson.indexOf('[')
        expect(JSON.parse(postponedJson.slice(arrayStart))[0]).toBe(0)
      }

      const readProbe = async () => {
        const res = await next.fetch('/api/probe')
        expect(res.status).toBe(200)
        const data = await res.json()
        expect(data).not.toBeNull()
        return data
      }

      const before = await readProbe()

      const htmlRes = await next.fetch('/empty-shell')
      expect(htmlRes.status).toBe(200)
      expect(await htmlRes.text()).toContain('empty-shell-via-tee')

      const after = await readProbe()

      const createTeeDelta = after.createTeeCalls - before.createTeeCalls
      const createFromTeeDelta =
        after.createFromTeeCalls - before.createFromTeeCalls

      if (isTurbopack) {
        expect(createTeeDelta).toBeGreaterThan(0)
        expect(createFromTeeDelta).toBeGreaterThan(0)
        expect(after.maxRowsByValue).toBeGreaterThan(0)
      } else {
        expect(createTeeDelta).toBe(0)
        expect(createFromTeeDelta).toBe(0)
      }
    })
  }
})
