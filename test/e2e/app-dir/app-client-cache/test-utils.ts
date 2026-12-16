import type { NextInstance, Playwright } from 'e2e-utils'
import type { Page } from 'playwright'
import { createRouterAct } from 'router-act'

export async function expectFullPagePrefetch(next: NextInstance) {
  let page!: Page
  const browser = await next.browser('/prefetch', {
    beforePageLoad(p) {
      page = p
    },
  })
  const act = createRouterAct(page)

  // The home page prefetches two URLs with the same pathname. Reveal just
  // the link we're testing and wait for its page data before navigating.
  await act(
    async () => {
      await browser.elementById('show-link').click()
    },
    { includes: 'random-number' }
  )

  // The destination may prefetch its back link to /. Only a new request
  // for /0 would mean the prefetched page wasn't reused.
  const requests: string[] = []
  page.on('request', (request) => requests.push(getPathname(request.url())))
  await browser.elementByCss('[href="/0?timeout=0"]').click()
  await browser.waitForElementByCss('#random-number')
  expect(requests).not.toContain('/0')
}

export const getPathname = (url: string) => {
  const urlObj = new URL(url)
  return urlObj.pathname
}

export const browserConfigWithFixedTime = {
  beforePageLoad: (page) => {
    page.addInitScript(() => {
      const startTime = new Date()
      const fixedTime = new Date('2023-04-17T00:00:00Z')

      // Override the Date constructor
      // @ts-ignore
      // oxlint-disable-next-line eslint-js/no-native-reassign
      Date = class extends Date {
        constructor() {
          super()
          // @ts-ignore
          return new startTime.constructor(fixedTime)
        }

        static now() {
          return fixedTime.getTime()
        }
      }
    })
  },
}

export const fastForwardTo = (ms) => {
  // Increment the fixed time by the specified duration
  const currentTime = new Date()
  currentTime.setTime(currentTime.getTime() + ms)

  // Update the Date constructor to use the new fixed time
  // @ts-ignore
  // oxlint-disable-next-line eslint-js/no-native-reassign
  Date = class extends Date {
    constructor() {
      super()
      // @ts-ignore
      return new currentTime.constructor(currentTime)
    }

    static now() {
      return currentTime.getTime()
    }
  }
}

export const createRequestsListener = async (browser: Playwright) => {
  // wait for network idle
  await browser.waitForIdleNetwork()

  let requests = []

  browser.on('request', (req) => {
    requests.push([req.url(), !!req.headers()['next-router-prefetch']])
  })

  await browser.refresh()

  return {
    getRequests: () => requests,
    clearRequests: () => {
      requests = []
    },
  }
}
