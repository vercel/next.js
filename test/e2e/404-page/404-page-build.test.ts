import { isNextStart, nextTestSetup } from 'e2e-utils'

;(isNextStart ? describe : describe.skip)('404 Page build validation', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })
  if (skipped) return

  const gip404Err =
    /`pages\/404` can not have getInitialProps\/getServerSideProps/

  it('shows error with getInitialProps in pages/404 build', async () => {
    await next.patchFile(
      'pages/404.js',
      `
      const page = () => 'custom 404 page'
      page.getInitialProps = () => ({ a: 'b' })
      export default page
    `
    )
    const { exitCode } = await next.build()
    expect(exitCode).toBe(1)
    expect(next.cliOutput).toMatch(gip404Err)
  })

  it('does not show error with getStaticProps in pages/404 build', async () => {
    await next.patchFile(
      'pages/404.js',
      `
      const page = () => 'custom 404 page'
      export const getStaticProps = () => ({ props: { a: 'b' } })
      export default page
    `
    )
    const { exitCode, cliOutput } = await next.build()
    expect(exitCode).toBe(0)
    expect(cliOutput).not.toMatch(gip404Err)
  })

  it('shows error with getServerSideProps in pages/404 build', async () => {
    await next.patchFile(
      'pages/404.js',
      `
      const page = () => 'custom 404 page'
      export const getServerSideProps = () => ({ props: { a: 'b' } })
      export default page
    `
    )
    const { exitCode } = await next.build()
    expect(exitCode).toBe(1)
    expect(next.cliOutput).toMatch(gip404Err)
  })
})
