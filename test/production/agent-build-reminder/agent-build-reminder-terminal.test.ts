import path from 'path'
import resolveFrom from 'resolve-from'
import { FileRef, nextTestSetup } from 'e2e-utils'

// Separate from the other tests: node-pty is a dependency only this needs.
describe('agent build reminder in a terminal', () => {
  const { next } = nextTestSetup({
    files: {
      app: new FileRef(path.join(__dirname, 'app')),
      'pnpm-workspace.yaml': `allowBuilds:
  node-pty: true
`,
    },
    skipStart: true,
    nextConfig: { experimental: { agentVerification: true } },
    dependencies: { 'node-pty': '0.10.1' },
  })

  it('says nothing in an interactive terminal', async () => {
    const pty = require(resolveFrom(next.testDir, 'node-pty'))
    const output = await new Promise<string>((resolve, reject) => {
      let data = ''
      const build = pty.spawn(
        process.execPath,
        [resolveFrom(next.testDir, 'next/dist/bin/next'), 'build'],
        {
          cwd: next.testDir,
          env: { ...process.env, AI_AGENT: 'test', CI: '', GITHUB_ACTIONS: '' },
        }
      )
      build.on('data', (chunk: string) => (data += chunk))
      build.on('exit', (code: number) =>
        code === 0 ? resolve(data) : reject(new Error(data))
      )
    })

    expect(output).toContain('Route (app)')
    expect(output).not.toContain('Still editing?')
  })
})
