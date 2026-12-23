import { isNextStart, nextTestSetup } from 'e2e-utils'

;(isNextStart ? describe : describe.skip)('404 Page build validation', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })
  if (skipped) return

  const gip404Err =
    /`pages\/404` can not have getInitialProps\/getServerSideProps/
  const original404Content = `const page = () => 'custom 404 page'
export default page
`

  beforeEach(async () => {
    // Restore original 404.js content before each test
    await next.patchFile('pages/404.js', original404Content)
    // Stop server if running
    try {
      await next.stop()
    } catch (e) {
      // Ignore if already stopped
    }
  })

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

  it('should not cache for custom 404 page with gssp and revalidate disabled', async () => {
    await next.patchFile(
      'pages/404.js',
      `
      const page = () => 'custom 404 page'
      export async function getStaticProps() { return { props: {} } }
      export default page
    `
    )
    const { exitCode } = await next.build()
    expect(exitCode).toBe(0)
    await next.start()

    const res404 = await next.fetch('/404')
    const resNext = await next.fetch('/_next/abc')

    expect(res404.headers.get('Cache-Control')).toBe(
      'private, no-cache, no-store, max-age=0, must-revalidate'
    )
    expect(resNext.headers.get('Cache-Control')).toBe(
      'private, no-cache, no-store, max-age=0, must-revalidate'
    )
  })

  it('should not cache for custom 404 page with gssp and revalidate enabled', async () => {
    await next.patchFile(
      'pages/404.js',
      `
      const page = () => 'custom 404 page'
      export async function getStaticProps() { return { props: {}, revalidate: 1 } }
      export default page
    `
    )
    const { exitCode } = await next.build()
    expect(exitCode).toBe(0)
    await next.start()

    const res404 = await next.fetch('/404')
    const resNext = await next.fetch('/_next/abc')

    expect(res404.headers.get('Cache-Control')).toBe(
      'private, no-cache, no-store, max-age=0, must-revalidate'
    )
    expect(resNext.headers.get('Cache-Control')).toBe(
      'private, no-cache, no-store, max-age=0, must-revalidate'
    )
  })

  it('should not cache for custom 404 page without gssp', async () => {
    const { exitCode } = await next.build()
    expect(exitCode).toBe(0)
    await next.start()

    const res404 = await next.fetch('/404')
    const resNext = await next.fetch('/_next/abc')

    expect(res404.headers.get('Cache-Control')).toBe(null)
    expect(resNext.headers.get('Cache-Control')).toBe(
      'private, no-cache, no-store, max-age=0, must-revalidate'
    )
  })
})
