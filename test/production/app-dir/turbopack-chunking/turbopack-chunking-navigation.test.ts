import {
  mergeAll,
  mergeAllWithMaxChunkSize,
  mergeAllWithMaxServerChunkSize,
  serverMergeAll,
  setupChunkingTest,
} from './turbopack-chunking.util'

// `experimental.turbopackChunking` only affects Turbopack production builds, so
// this suite is Turbopack-only. Webpack uses a different chunker and ignores it.
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'experimental.turbopackChunking',
  () => {
    const { next, build } = setupChunkingTest()

    // Component chunks of merged chunks must still work when merging respects a maximum size.
    const mergeAllWithMaxChunkSizeAndComponentChunks = {
      ...mergeAllWithMaxChunkSize,
      generateComponentChunks: true,
      minComponentChunkSize: 0,
    }

    it.each([
      ['custom chunking', { ...mergeAll, ...serverMergeAll }],
      ['maxChunkSize', mergeAllWithMaxChunkSize],
      [
        'maxChunkSize and component chunks',
        mergeAllWithMaxChunkSizeAndComponentChunks,
      ],
      ['maxServerChunkSize', mergeAllWithMaxServerChunkSize],
    ])('renders and navigates correctly with %s', async (_, chunking) => {
      await build(chunking)
      await next.start()
      try {
        const browser = await next.browser('/')
        expect(await browser.elementByCss('#home').text()).toBe('home')
        await browser
          .elementByCss('a[href="/a"]')
          .click()
          .waitForElementByCss('#page-a')
        expect(await browser.elementByCss('#page-a').text()).toBe('page a')
      } finally {
        await next.stop()
      }
    })
  }
)
