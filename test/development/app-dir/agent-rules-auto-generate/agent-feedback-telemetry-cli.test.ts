import { nextTestSetup } from 'e2e-utils'
import fs from 'fs'
import path from 'path'
import execa from 'execa'
import Conf from 'next/dist/compiled/conf'
import { NON_CI_ENV, staleAgentFeedbackBlock } from './agent-rules.util'

describe('agent-feedback CLI with project telemetry opt-out', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    nextConfig: {
      experimental: {
        agentFeedback: true,
      },
    },
  })
  const existingInstructions = `# Team rules\n\n${staleAgentFeedbackBlock()}\n`

  beforeAll(async () => {
    await next.patchFile('AGENTS.md', existingInstructions)
  })

  function runFeedbackInstructions(savedPreferencesDir?: string) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...NON_CI_ENV,
      NODE_ENV: 'development',
      NEXT_PRIVATE_SKIP_CANARY_CHECK: '1',
    }
    // Model a fresh agent shell that has not exported the project opt-out.
    delete env.NEXT_TELEMETRY_DISABLED
    delete env.DO_NOT_TRACK
    delete env.__NEXT_PROCESSED_ENV

    const preloadArgs = [
      '--require',
      path.join(__dirname, 'block-feedback-network.js'),
    ]
    if (savedPreferencesDir) {
      delete env.XDG_CONFIG_HOME
      env.NEXT_TEST_TELEMETRY_CONFIG_DIR = savedPreferencesDir
      preloadArgs.push(
        '--require',
        path.join(__dirname, 'feedback-telemetry-preferences.js')
      )
    }

    return execa(
      process.execPath,
      [
        ...preloadArgs,
        require.resolve('next/dist/bin/next', { paths: [next.testDir] }),
        'internal',
        'agent-feedback-instructions',
      ],
      { cwd: next.testDir, env, extendEnv: false, reject: false }
    )
  }

  it.each(['.env.local', '.env.development.local'])(
    'does not contact the remote gate when telemetry is disabled in %s',
    async (envFile) => {
      // First prove the command would contact the gate without the dotenv file.
      const control = await runFeedbackInstructions()
      expect(control.stderr).toContain(
        'Unexpected agent feedback network request'
      )
      expect(control.exitCode).toBe(1)

      await next.patchFile(envFile, 'NEXT_TELEMETRY_DISABLED=1\n')
      try {
        const result = await runFeedbackInstructions()
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toBe('')
        expect(result.stderr).toBe('')
        expect(
          fs.readFileSync(path.join(next.testDir, 'AGENTS.md'), 'utf-8')
        ).toBe(existingInstructions)
      } finally {
        await next.deleteFile(envFile)
      }
    }
  )

  it('does not contact the remote gate when DO_NOT_TRACK is set in .env.local', async () => {
    await next.patchFile('.env.local', 'DO_NOT_TRACK=1\n')
    try {
      const result = await runFeedbackInstructions()
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe('')
    } finally {
      await next.deleteFile('.env.local')
    }
  })

  it.each(['next_telemetry_disabled', 'Next_Telemetry_Disabled'])(
    'honors native environment casing for the dotenv opt-out %s',
    async (key) => {
      await next.patchFile('.env.local', `${key}=1\n`)
      try {
        const result = await runFeedbackInstructions()
        expect(result.stdout).toBe('')
        if (process.platform === 'win32') {
          expect(result.exitCode).toBe(0)
          expect(result.stderr).toBe('')
        } else {
          expect(result.exitCode).toBe(1)
          expect(result.stderr).toContain(
            'Unexpected agent feedback network request'
          )
        }
      } finally {
        await next.deleteFile('.env.local')
      }
    }
  )

  it.each(['.env.local', '.env.development.local'])(
    'does not follow a dotenv link in %s or contact the remote gate',
    async (envFile) => {
      const target = path.join(next.testDir, 'dotenv-link-target')
      fs.mkdirSync(target, { recursive: true })
      const link = path.join(next.testDir, envFile)
      // Junctions also work on Windows runners without symlink privileges.
      fs.symlinkSync(target, link, 'junction')
      try {
        const result = await runFeedbackInstructions()
        expect({
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        }).toEqual({
          exitCode: 0,
          stdout: '',
          stderr: '',
        })
      } finally {
        fs.unlinkSync(link)
      }
    }
  )

  it('does not read oversized dotenv files or contact the remote gate', async () => {
    await next.patchFile('.env.local', '#'.repeat(1024 * 1024 + 1))
    try {
      const result = await runFeedbackInstructions()
      expect({
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      }).toEqual({
        exitCode: 0,
        stdout: '',
        stderr: '',
      })
    } finally {
      await next.deleteFile('.env.local')
    }
  })

  it.each([false, true])(
    'preserves the saved telemetry preference (enabled: %s) when dotenv redirects XDG_CONFIG_HOME',
    async (enabled) => {
      const savedPreferencesDir = path.join(next.testDir, 'saved-preferences')
      const preferences = new Conf({
        projectName: 'nextjs',
        cwd: savedPreferencesDir,
      })
      preferences.set('telemetry.enabled', enabled)

      const redirectedDir = path
        .join(next.testDir, 'redirected-preferences')
        .replace(/\\/g, '/')
      await next.patchFile('.env.local', `XDG_CONFIG_HOME="${redirectedDir}"\n`)
      try {
        const result = await runFeedbackInstructions(savedPreferencesDir)
        expect(result.stdout).toBe('')
        if (enabled) {
          expect(result.exitCode).toBe(1)
          expect(result.stderr).toContain('Original telemetry environment')
          expect(result.stderr).toContain(
            'Unexpected agent feedback network request'
          )
          expect(result.stderr).not.toContain(
            'Redirected telemetry environment'
          )
        } else {
          expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
            exitCode: 0,
            stderr: '',
          })
        }
      } finally {
        await next.deleteFile('.env.local')
      }
    }
  )
})
