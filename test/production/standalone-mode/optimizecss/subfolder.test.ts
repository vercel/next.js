import { nextTestSetup } from 'e2e-utils'
import {
  findPort,
  initNextServerScript,
  killApp,
  renderViaHTTP,
} from 'next-test-utils'
import fs from 'fs-extra'
import path from 'node:path'
import type { ChildProcess } from 'node:child_process'

describe.each(['web', 'apps/site'])(
  'standalone mode and optimizeCss built from subfolder %p',
  (subfolder) => {
    const { next, skipped } = nextTestSetup({
      files: {
        [path.join(subfolder, 'pages/index.js')]: `
          import styles from './index.module.css'

          export function getServerSideProps() {
            return { props: {} }
          }

          export default function Page() {
            return <p className={styles.home}>hello world</p>
          }
        `,
        [path.join(subfolder, 'pages/index.module.css')]: `
          .home {
            background: orange;
          }
        `,
      },
      nextConfig: {
        experimental: {
          optimizeCss: true,
        },
        output: 'standalone',
      },
      dependencies: {
        critters: '0.0.16',
      },
      skipStart: true,
      skipDeployment: true,
      // TODO optimizeCss is broken when ?dpl is added to CSS URLs
      disableAutoSkewProtection: true,
    })
    if (skipped) return

    let server: ChildProcess
    let port: number

    beforeAll(async () => {
      const { exitCode } = await next.build({ args: [subfolder] })
      if (exitCode !== 0) throw new Error(`Fixture build failed: ${exitCode}`)

      const projectDir = path.join(next.testDir, subfolder)
      const standaloneDir = path.join(projectDir, '.next/standalone', subfolder)
      await fs.copy(
        path.join(projectDir, '.next/static'),
        path.join(standaloneDir, '.next/static')
      )

      port = await findPort()
      server = await initNextServerScript(
        path.join(standaloneDir, 'server.js'),
        /- Local:/,
        { ...process.env, PORT: String(port), HOSTNAME: '127.0.0.1' },
        undefined,
        { cwd: next.testDir }
      )
    })

    afterAll(async () => {
      if (server) await killApp(server)
    })

    it('inlines the critical css', async () => {
      const html = await renderViaHTTP(`http://127.0.0.1:${port}`, '/')

      expect(html).toContain('hello world')
      expect(html).toContain('background:orange')
    })
  }
)
