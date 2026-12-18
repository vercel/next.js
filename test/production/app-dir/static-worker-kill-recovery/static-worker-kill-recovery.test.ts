import { nextTestSetup } from 'e2e-utils'

const RECOVERY_WARNING =
  'A static worker was killed while collecting page data, possibly for running out of memory.'

// A page kills its static worker with SIGKILL during `next build`, as the OOM
// killer would. The suite runs `next build` itself, twice, so it can't run in
// deploy mode, and the recovery is Linux-only.
// @force-gate !deploy && linux
describe('static worker kill recovery', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('retries the killed work and completes the build with staticGenerationAdaptive', async () => {
    const { exitCode, cliOutput } = await next.build()
    expect(exitCode).toBe(0)
    expect(cliOutput.split(RECOVERY_WARNING)).toHaveLength(2)

    await next.start({ skipBuild: true })
    try {
      expect((await next.render$('/a'))('p').text()).toBe('slug: a')
      expect((await next.render$('/b'))('p').text()).toBe('slug: b')
    } finally {
      await next.stop()
    }
  })

  it('fails the build without staticGenerationAdaptive', async () => {
    await next.deleteFile('worker-killed.txt')
    await next.patchFile('next.config.ts', 'export default {}')
    const { exitCode, cliOutput } = await next.build()
    expect(exitCode).not.toBe(0)
    expect(cliOutput).not.toContain(RECOVERY_WARNING)
  })
})
