import { nextTestSetup } from 'e2e-utils'
import { retry, toggleDevToolsIndicatorPopover } from 'next-test-utils'
import { REQUEST_INSIGHT_REQUEST_SPAN_TYPE } from 'next/dist/shared/lib/request-insights'
import type { RequestInsight } from './request-insights.types'

describe('request insights', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // Request Insights receives React timings only over Turbopack's HMR socket.
  // @force-gate turbopack
  it('expands React timings separately and preserves span inspection', async () => {
    const editorRequests: URL[] = []
    let mappingRequests = 0
    const browser = await next.browser('/', {
      async beforePageLoad(page) {
        await page.route('**/__nextjs_launch-editor**', async (route) => {
          editorRequests.push(new URL(route.request().url()))
          await route.fulfill({ status: 204 })
        })
        page.on('request', (request) => {
          if (request.url().includes('/__nextjs_original-stack-frames'))
            mappingRequests++
        })
      },
    })
    await openRequestInsightsPanel(browser)
    const group = browser
      .locator('nextjs-portal .request-insights-react-toggle')
      .first()
    const intervals = browser.locator(
      'nextjs-portal [data-react-kind="component"]'
    )
    await retry(async () => {
      expect(await group.getAttribute('aria-expanded')).toBe('false')
    })
    expect(await intervals.count()).toBe(0)
    const mainRows = await browser
      .locator('nextjs-portal .request-insights-span-row')
      .count()
    await group.click()
    await retry(async () => {
      expect(await intervals.count()).toBeGreaterThan(0)
    })
    const greeting = browser.locator(
      'nextjs-portal [data-react-kind="component"]:has-text("render Greeting")'
    )
    expect(mappingRequests).toBe(0)
    await greeting.locator('[data-react-source-link]').click()
    await retry(async () => {
      expect(editorRequests).toHaveLength(1)
    })
    expect(editorRequests[0].searchParams.get('file')).toMatch(
      /app\/page\.tsx$/
    )
    expect(editorRequests[0].searchParams.get('line1')).toBe('6')
    expect(
      Number(editorRequests[0].searchParams.get('column1'))
    ).toBeGreaterThan(0)
    await greeting.click({ button: 'right' })
    await browser
      .locator('nextjs-portal .request-insights-context-menu')
      .getByText('Open render location', { exact: true })
      .click()
    await retry(async () => {
      expect(editorRequests).toHaveLength(2)
    })
    expect(editorRequests[1].search).toBe(editorRequests[0].search)
    await browser
      .locator(
        'nextjs-portal .request-insights-react-pass .request-insights-trace-rows'
      )
      .focus()
    await browser.keydown('Enter')
    await retry(async () => {
      expect(editorRequests).toHaveLength(3)
    })
    expect(editorRequests[2].search).toBe(editorRequests[0].search)
    const interval = intervals.first()
    const spanId = await interval.getAttribute('data-trace-item-id')
    await interval.hover()
    await retry(async () => {
      expect(
        await browser
          .locator('nextjs-portal .request-insights-trace-tooltip')
          .isVisible()
      ).toBe(true)
    })
    await interval.click({ button: 'right' })
    const menu = browser.locator('nextjs-portal .request-insights-context-menu')
    await retry(async () => {
      expect(await menu.innerText()).toContain('Copy span ID')
      expect(await menu.innerText()).toContain('Copy agent prompt')
      expect(await menu.innerText()).toContain(spanId!.split(':')[1])
    })
    await browser
      .locator('nextjs-portal .request-insights-context-backdrop')
      .click({ position: { x: 10, y: 10 } })
    await retry(async () => {
      expect(await menu.count()).toBe(0)
    })
    await group.click()
    await retry(async () => {
      expect(await intervals.count()).toBe(0)
      expect(
        await browser
          .locator('nextjs-portal .request-insights-span-row')
          .count()
      ).toBe(mainRows)
    })
  })

  // Request Insights receives React timings only over Turbopack's HMR socket.
  // @force-gate turbopack
  it('keeps cached React intervals without counting them as new executions', async () => {
    const browser = await next.browser('/cached-timings')
    const generation = await browser.elementByCss('#cached-generation').text()
    expect(generation).not.toBe('')
    let before: { requests: RequestInsight[] }
    await retry(async () => {
      before = await next
        .fetch('/_next/development/request-insights')
        .then((response) => response.json())
      const coldRequest = before.requests.find(
        (request: RequestInsight) =>
          request.kind !== 'instant-insights' &&
          request.route === '/cached-timings'
      ) as RequestInsight | undefined
      expect(coldRequest).toBeDefined()
      expect(coldRequest!.spans).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            attributes: expect.objectContaining({
              'next.span_type': 'ReactServerComponents.component',
              'next.span_name': 'render CachedTree',
              'next.rsc.environment': 'Server',
            }),
          }),
        ])
      )
      expect(
        coldRequest!.spans.filter(
          (span) => span.name === 'ReactServerComponents.incomplete'
        )
      ).toEqual([])
    })
    const existing = new Set(
      before!.requests.map((request: RequestInsight) => request.requestId)
    )
    await browser.refresh()
    expect(await browser.elementByCss('#cached-generation').text()).toBe(
      generation
    )

    await retry(async () => {
      const snapshot = await next
        .fetch('/_next/development/request-insights')
        .then((response) => response.json())
      const request = snapshot.requests.find(
        (request: RequestInsight) =>
          !existing.has(request.requestId) &&
          request.kind !== 'instant-insights' &&
          request.route === '/cached-timings'
      ) as RequestInsight | undefined
      expect(request).toBeDefined()
      expect(request!.spans).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            attributes: expect.objectContaining({
              'next.span_type': 'ReactServerComponents.component',
              'next.span_name': 'render CachedLeaf',
              'next.rsc.environment': 'Cache',
            }),
          }),
        ])
      )
      expect(
        request!.spans.some(
          (span) => span.name === 'ReactServerComponents.incomplete'
        )
      ).toBe(false)
    })
  })

  // Request Insights receives React timings only over Turbopack's HMR socket.
  // @force-gate turbopack
  it('records browser-decoded React timings for initial loads, navigation and action responses', async () => {
    type BrowserRequest = {
      requestId: string
      htmlRequestId: string
      method: string
    }
    let navigation: BrowserRequest | undefined
    let action: BrowserRequest | undefined
    const browser = await next.browser('/decoder-observations', {
      beforePageLoad(page) {
        page.on('request', (request) => {
          if (
            new URL(request.url()).pathname !==
            '/decoder-observations/destination'
          ) {
            return
          }
          const headers = request.headers()
          const identity = {
            requestId: headers['x-nextjs-request-id'],
            htmlRequestId: headers['x-nextjs-html-request-id'],
            method: request.method(),
          }
          if (request.method() === 'POST' && headers['next-action']) {
            action = identity
          } else if (
            request.method() === 'GET' &&
            headers.rsc === '1' &&
            headers['next-router-prefetch'] !== '1'
          ) {
            navigation = identity
          }
        })
      },
    })

    async function readSnapshot() {
      return (await next
        .fetch('/_next/development/request-insights')
        .then((response) => response.json())) as {
        requests: RequestInsight[]
      }
    }

    async function existingRequestIds() {
      return new Set(
        (await readSnapshot()).requests.map((request) => request.requestId)
      )
    }

    async function expectDecodedTimings(
      identity: BrowserRequest,
      existing: Set<string>
    ) {
      expect(identity.requestId).toBeTruthy()
      expect(identity.htmlRequestId).toBeTruthy()
      await retry(async () => {
        const snapshot = await readSnapshot()
        const matches = snapshot.requests.filter(
          (entry) =>
            !existing.has(entry.requestId) &&
            entry.kind !== 'instant-insights' &&
            entry.route === '/decoder-observations/destination' &&
            entry.htmlRequestId === identity.htmlRequestId &&
            entry.spans.some(
              (span) =>
                span.attributes?.['next.span_type'] ===
                  REQUEST_INSIGHT_REQUEST_SPAN_TYPE &&
                span.attributes?.['http.method'] === identity.method
            ) &&
            entry.spans.some(
              (span) =>
                span.attributes?.['next.span_name'] ===
                'render DecoderObservedContent'
            )
        )
        expect(matches).toHaveLength(1)
        const request = matches[0]
        expect(request.requestId).not.toBe(identity.requestId)
        expect(request).toMatchObject({
          htmlRequestId: identity.htmlRequestId,
          route: '/decoder-observations/destination',
          source: 'page',
        })
        const parent = request.spans.find(
          (span) =>
            span.attributes?.['next.span_type'] ===
            REQUEST_INSIGHT_REQUEST_SPAN_TYPE
        )
        expect(parent?.traceId).toBeTruthy()
        expect(parent?.spanId).toBeTruthy()
        const intervals = request.spans.filter(
          (span) => span.attributes?.['next.rsc.kind'] === 'component'
        )
        expect(intervals).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              attributes: expect.objectContaining({
                'next.span_name': 'render DecoderObservedContent',
                'next.rsc.observation': 'decoded',
              }),
            }),
          ])
        )
        for (const interval of intervals) {
          expect(interval.traceId).toBe(parent!.traceId)
          expect(interval.parentSpanId).toBe(parent!.spanId)
          expect(interval.spanId).toBeTruthy()
        }
        expect(new Set(intervals.map((span) => span.spanId)).size).toBe(
          intervals.length
        )
        const observedContent = intervals.filter(
          (span) =>
            span.attributes?.['next.span_name'] ===
            'render DecoderObservedContent'
        )
        const intervalKeys = observedContent.map((span) =>
          JSON.stringify([
            span.attributes?.['next.rsc.render_id'],
            span.startTime,
            span.durationMs,
          ])
        )
        expect(new Set(intervalKeys).size).toBe(intervalKeys.length)
      })
    }

    const initialRequestId = await browser.eval('self.__next_r')
    await retry(async () => {
      const snapshot = await readSnapshot()
      expect(snapshot.requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            htmlRequestId: initialRequestId,
            route: '/decoder-observations',
            spans: expect.arrayContaining([
              expect.objectContaining({
                attributes: expect.objectContaining({
                  'next.rsc.kind': 'component',
                }),
              }),
            ]),
          }),
        ])
      )
    })

    const beforeNavigation = await existingRequestIds()
    await browser.elementById('decoder-navigation').click()
    const generation = await browser.elementById('decoder-generation').text()
    expect(generation).not.toBe('')
    expect(navigation).toBeDefined()
    await expectDecodedTimings(navigation!, beforeNavigation)

    const beforeAction = await existingRequestIds()
    await browser.elementById('decoder-rerender').click()
    await retry(async () => {
      expect(await browser.elementById('decoder-generation').text()).not.toBe(
        generation
      )
    })
    expect(action).toBeDefined()
    expect(action!.requestId).not.toBe(navigation!.requestId)
    expect(action!.htmlRequestId).toBe(navigation!.htmlRequestId)
    await expectDecodedTimings(action!, beforeAction)
    await waitForNoRedbox(browser)
  })


  async function openRequestInsightsPanel(
    browser: Awaited<ReturnType<typeof next.browser>>
  ) {
    await toggleDevToolsIndicatorPopover(browser)
    await browser.elementByCss('[data-request-insights]').click()
    await browser.waitForElementByCss('.request-insights-list-toolbar')
    // The panel selector menu stays mounted for its exit animation and its
    // click-outside handler would close the freshly opened panel. Wait for
    // it to fully unmount before interacting with the panel.
    await retry(async () => {
      const selectorMenuGone = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return !root?.querySelector('#nextjs-dev-tools-menu')
      })
      expect(selectorMenuGone).toBe(true)
    })
  }

  async function patchRequestInsightsConfig(patch: {
    showInternal?: boolean
    verbose?: boolean
  }) {
    const response = await next.fetch('/__nextjs_devtools_config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestInsights: patch }),
    })
    expect(response.status).toBe(204)
  }

  let shouldResetRequestInsightsConfig = false
  afterEach(async () => {
    if (!shouldResetRequestInsightsConfig) {
      return
    }

    await patchRequestInsightsConfig({
      showInternal: false,
      verbose: false,
    })
    shouldResetRequestInsightsConfig = false
  })

  it('persists verbose trace settings', async () => {
    const browser = await next.browser('/instant-insights')
    shouldResetRequestInsightsConfig = true

    function getSettingsMenuState(): Promise<{
      open: boolean
      checked: string | null
      diagnosisVisible: boolean
    }> {
      return browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const item = Array.from(
          root?.querySelectorAll('.request-insights-settings-item') ?? []
        ).find((candidate) => candidate.textContent?.includes('Verbose traces'))
        return {
          open: !!root?.querySelector('.request-insights-settings-menu'),
          checked:
            item
              ?.querySelector('.request-insights-settings-checkbox')
              ?.getAttribute('data-checked') ?? null,
          diagnosisVisible: Boolean(
            root?.querySelector('.request-insights-diagnosis')
          ),
        }
      })
    }

    function getSpanRowCount(): Promise<number> {
      return browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return root?.querySelectorAll('.request-insights-span-row').length ?? 0
      })
    }

    await openRequestInsightsPanel(browser)
    await retry(async () => {
      const selectedRegularRequest = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const row = Array.from(
          root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ??
            []
        ).find(
          (candidate) =>
            !candidate.textContent?.includes('Instant Insights') &&
            !candidate.textContent?.includes('Background')
        )
        row?.click()
        return row !== undefined
      })
      expect(selectedRegularRequest).toBe(true)
    })
    await browser.elementByCss('.request-insights-settings-trigger').click()

    await retry(async () => {
      expect(await getSettingsMenuState()).toEqual({
        open: true,
        checked: null,
        diagnosisVisible: false,
      })
    })

    let defaultSpanRowCount = 0
    await retry(async () => {
      defaultSpanRowCount = await getSpanRowCount()
      expect(defaultSpanRowCount).toBeGreaterThan(0)
    })

    await browser
      .elementByCss(
        '.request-insights-settings-item:has-text("Verbose traces")'
      )
      .click()

    await retry(async () => {
      expect(await getSettingsMenuState()).toEqual({
        open: true,
        checked: 'true',
        diagnosisVisible: true,
      })
      expect(await getSpanRowCount()).toBeGreaterThan(defaultSpanRowCount)
    })

    await retry(async () => {
      const config = JSON.parse(
        await next.readFile('build/dev/cache/next-devtools-config.json')
      )
      expect(config.requestInsights?.verbose).toBe(true)
    })

    await browser.elementByCss('.request-insights-details').click()
    await retry(async () => {
      expect((await getSettingsMenuState()).open).toBe(false)
    })

    await browser.refresh()
    await openRequestInsightsPanel(browser)
    await browser.elementByCss('.request-insights-settings-trigger').click()

    await retry(async () => {
      expect(await getSettingsMenuState()).toEqual({
        open: true,
        checked: 'true',
        diagnosisVisible: true,
      })
    })
  })

  it('restores Internal activity across an overlay reload', async () => {
    const browser = await next.browser('/instant-insights')
    shouldResetRequestInsightsConfig = true

    await patchRequestInsightsConfig({ showInternal: true })
    await retry(async () => {
      const config = JSON.parse(
        await next.readFile('build/dev/cache/next-devtools-config.json')
      )
      expect(config.requestInsights?.showInternal).toBe(true)
    })

    await browser.refresh()
    await browser.elementById('emit-request-insights-snapshot').click()
    await openRequestInsightsPanel(browser)
    await browser.elementByCss('.request-insights-settings-trigger').click()

    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const item = Array.from(
          root?.querySelectorAll('.request-insights-settings-item') ?? []
        ).find((candidate) =>
          candidate.textContent?.includes('Internal activity')
        )
        return {
          checked:
            item
              ?.querySelector('.request-insights-settings-checkbox')
              ?.getAttribute('data-checked') ?? null,
          syntheticInternalVisible: Array.from(
            root?.querySelectorAll(
              '.request-insights-row[data-internal="true"]'
            ) ?? []
          ).some((row) =>
            row.getAttribute('aria-label')?.includes('/synthetic-internal')
          ),
        }
      })

      expect(state).toEqual({
        checked: 'true',
        syntheticInternalVisible: true,
      })
    })

    await browser.elementByCss('.request-insights-settings-trigger').click()
    await browser
      .elementByCss('.request-insights-row[aria-label*="/synthetic-internal"]')
      .click()
    await retry(async () => {
      expect(
        await browser.elementByCss('.request-insights-overview').text()
      ).toContain('1 span, 3 omitted')
    })
  })

  it('contains Request Insights scrolling inside the overlay panes', async () => {
    const browser = await next.browser('/instant-insights')

    await browser.eval(() =>
      Promise.all(
        Array.from({ length: 40 }, (_, index) =>
          fetch(`/api/source?scroll-test=${index}`)
        )
      )
    )
    await openRequestInsightsPanel(browser)

    await retry(async () => {
      const state = await browser.eval(() => {
        document.body.style.minHeight = '300vh'
        window.scrollTo(0, 200)

        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const list = root?.querySelector<HTMLElement>(
          '.request-insights-list-scroll'
        )
        const details = root?.querySelector<HTMLElement>(
          '.request-insights-details'
        )
        const row = root?.querySelector<HTMLElement>('.request-insights-row')
        const pageScrollBefore = window.scrollY

        if (list) {
          list.scrollTop = list.scrollHeight
          list.scrollBy({ top: 100 })
        }

        return {
          detailsOverscroll: details
            ? getComputedStyle(details).overscrollBehaviorY
            : null,
          listOverflow: list ? getComputedStyle(list).overflowY : null,
          listOverscroll: list
            ? getComputedStyle(list).overscrollBehaviorY
            : null,
          nativeScrollbarWidth: list
            ? getComputedStyle(list).scrollbarWidth
            : null,
          overlayScrollbarVisible: Boolean(
            root?.querySelector('.request-insights-list-scrollbar')
          ),
          rowFillsViewport:
            list && row
              ? row.getBoundingClientRect().right ===
                list.getBoundingClientRect().right
              : false,
          rowContentContained: row
            ? row.scrollHeight <= row.clientHeight
            : false,
          listScrollable: list
            ? list.scrollHeight > list.clientHeight && list.scrollTop > 0
            : false,
          mountedRowCount:
            root?.querySelectorAll('.request-insights-row').length ?? 0,
          pageScrollBefore,
          pageScrollAfter: window.scrollY,
        }
      })

      expect(state).toEqual({
        detailsOverscroll: 'contain',
        listOverflow: 'auto',
        listOverscroll: 'contain',
        nativeScrollbarWidth: 'none',
        overlayScrollbarVisible: true,
        rowContentContained: true,
        rowFillsViewport: true,
        listScrollable: true,
        mountedRowCount: expect.any(Number),
        pageScrollBefore: 200,
        pageScrollAfter: 200,
      })
      expect(state.mountedRowCount).toBeGreaterThan(0)
      expect(state.mountedRowCount).toBeLessThan(80)
    })
  })

  it('hides internal activity behind the settings menu', async () => {
    const browser = await next.browser('/instant-insights')
    shouldResetRequestInsightsConfig = true

    function getSettingsMenuItems(): Promise<
      Array<{ label: string | undefined; checked: string | null }>
    > {
      return browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return Array.from(
          root?.querySelectorAll('.request-insights-settings-item') ?? []
        ).map((item) => ({
          label: item.textContent?.trim(),
          checked:
            item
              .querySelector('.request-insights-settings-checkbox')
              ?.getAttribute('data-checked') ?? null,
        }))
      })
    }

    await openRequestInsightsPanel(browser)

    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const rows = Array.from(
          root?.querySelectorAll('.request-insights-row') ?? []
        )
        return {
          rowCount: rows.length,
          hasInstantInsightsRow: rows.some((row) =>
            row.textContent?.includes('Instant Insights')
          ),
        }
      })

      expect(state.rowCount).toBeGreaterThan(0)
      expect(state.hasInstantInsightsRow).toBe(false)
    })

    await browser.elementByCss('.request-insights-settings-trigger').click()
    await retry(async () => {
      expect(await getSettingsMenuItems()).toEqual([
        { label: 'Pause updates', checked: null },
        { label: 'Internal activity', checked: null },
        { label: 'Verbose traces', checked: null },
      ])
    })

    await browser
      .elementByCss(
        '.request-insights-settings-item:has-text("Internal activity")'
      )
      .click()
    await browser
      .elementByCss(
        '.request-insights-settings-item:has-text("Verbose traces")'
      )
      .click()

    await retry(async () => {
      const internalRows = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return Array.from(
          root?.querySelectorAll(
            '.request-insights-row[data-internal="true"]'
          ) ?? []
        ).map((row) => ({
          nested: row.hasAttribute('data-nested'),
          label: row.textContent ?? '',
        }))
      })

      expect(await getSettingsMenuItems()).toEqual([
        { label: 'Pause updates', checked: null },
        { label: 'Internal activity', checked: 'true' },
        { label: 'Verbose traces', checked: 'true' },
      ])
      expect(internalRows.length).toBeGreaterThan(0)
      expect(internalRows.some((row) => row.nested)).toBe(true)
      for (const row of internalRows) {
        expect(row.label).toContain('Instant Insights')
      }
    })

    await retry(async () => {
      const config = JSON.parse(
        await next.readFile('build/dev/cache/next-devtools-config.json')
      )
      expect(config.requestInsights).toEqual({
        showInternal: true,
        verbose: true,
      })
    })

    await browser.elementByCss('.request-insights-details').click()
    await browser.refresh()
    await openRequestInsightsPanel(browser)
    await browser.elementByCss('.request-insights-settings-trigger').click()

    await retry(async () => {
      expect(await getSettingsMenuItems()).toEqual([
        { label: 'Pause updates', checked: null },
        { label: 'Internal activity', checked: 'true' },
        { label: 'Verbose traces', checked: 'true' },
      ])
    })
  })

  it('shows Instant Insights without persisting the internal activity setting', async () => {
    await patchRequestInsightsConfig({ showInternal: false })
    const browser = await next.browser('/instant-insights')
    shouldResetRequestInsightsConfig = true

    await openRequestInsightsPanel(browser)
    await browser.elementByCss('.request-insights-filter-trigger').click()
    await browser
      .elementByCss(
        '.request-insights-filter-item[data-filter-value="activity:instant-insights"]'
      )
      .click()

    await retry(async () => {
      const internalRowCount = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return (
          root?.querySelectorAll('.request-insights-row[data-internal="true"]')
            .length ?? 0
        )
      })
      const config = JSON.parse(
        await next.readFile('build/dev/cache/next-devtools-config.json')
      )

      expect(internalRowCount).toBeGreaterThan(0)
      expect(config.requestInsights?.showInternal).toBe(false)
    })

    await browser.elementByCss('.request-insights-details').click()
    await browser.elementByCss('.request-insights-settings-trigger').click()

    await retry(async () => {
      const checked = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const item = Array.from(
          root?.querySelectorAll('.request-insights-settings-item') ?? []
        ).find((element) => element.textContent?.includes('Internal activity'))
        return item
          ?.querySelector('.request-insights-settings-checkbox')
          ?.getAttribute('data-checked')
      })

      expect(checked).toBeNull()
    })

    await browser.elementByCss('.request-insights-details').click()
    await browser.elementByCss('.request-insights-filter-trigger').click()
    await browser
      .elementByCss(
        '.request-insights-filter-item[data-filter-value="activity:instant-insights"]'
      )
      .click()

    await retry(async () => {
      const internalRowCount = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return root?.querySelectorAll(
          '.request-insights-row[data-internal="true"]'
        ).length
      })
      expect(internalRowCount).toBe(0)
    })
    const config = JSON.parse(
      await next.readFile('build/dev/cache/next-devtools-config.json')
    )
    expect(config.requestInsights?.showInternal).toBe(false)
  })

  it('filters typed request rows and pauses live updates', async () => {
    const browser = await next.browser('/instant-insights')
    expect((await next.fetch('/api/source?before=pause')).status).toBe(200)

    await openRequestInsightsPanel(browser)
    await browser.elementByCss('.request-insights-filter-trigger').click()
    await browser
      .elementByCss(
        '.request-insights-filter-item[data-filter-value="source:api"]'
      )
      .click()

    await retry(async () => {
      const rowTypes = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return Array.from(
          root?.querySelectorAll('.request-insights-request-type') ?? []
        ).map((type) => type.textContent?.trim())
      })
      expect(rowTypes.length).toBeGreaterThan(0)
      expect(new Set(rowTypes)).toEqual(new Set(['API']))
    })

    await browser.elementByCss('.request-insights-details').click()
    await browser.elementByCss('.request-insights-settings-trigger').click()
    await browser
      .elementByCss('.request-insights-settings-item:has-text("Pause updates")')
      .click()

    const pausedState = await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      return {
        rowCount: root?.querySelectorAll('.request-insights-row').length ?? 0,
        filterStatus: root?.querySelector('.request-insights-filter-status')
          ?.textContent,
      }
    })
    expect((await next.fetch('/api/source?while=paused')).status).toBe(200)

    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return {
          paused: root?.querySelector('.request-insights-paused-state')
            ?.textContent,
          rowCount: root?.querySelectorAll('.request-insights-row').length ?? 0,
          filterStatus: root?.querySelector('.request-insights-filter-status')
            ?.textContent,
        }
      })
      expect(state).toEqual({
        paused: 'Paused',
        ...pausedState,
      })
    })

    await browser.elementByCss('.request-insights-details').click()
    await browser.elementByCss('.request-insights-filter-trigger').click()
    expect(
      await browser
        .elementByCss(
          '.request-insights-filter-item[data-filter-value="source:page"]'
        )
        .getAttribute('data-disabled')
    ).toBeNull()
    await browser.elementByCss('.request-insights-filter-reset').click()
    await retry(async () => {
      const rowTypes = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return Array.from(
          root?.querySelectorAll('.request-insights-request-type') ?? []
        ).map((type) => type.textContent?.trim())
      })
      expect(rowTypes.some((type) => type?.startsWith('Page'))).toBe(true)
    })
    await browser.elementByCss('.request-insights-filter-trigger').click()
    await browser
      .elementByCss(
        '.request-insights-filter-item[data-filter-value="source:api"]'
      )
      .click()
    await browser.elementByCss('.request-insights-details').click()
    await browser.elementByCss('.request-insights-settings-trigger').click()
    await browser
      .elementByCss('.request-insights-settings-item:has-text("Pause updates")')
      .click()
    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return {
          paused: root?.querySelector('.request-insights-paused-state'),
          filterStatus: root?.querySelector('.request-insights-filter-status')
            ?.textContent,
        }
      })
      expect(state.paused).toBeNull()
      expect(state.filterStatus).not.toBe(pausedState.filterStatus)
    })
  })

  it('shows concrete request URLs, route params, and fetch origins', async () => {
    const browser = await next.browser('/products/blue?tab=details')

    await retry(async () => {
      expect(await browser.elementById('product-id').text()).toBe('blue')
    })
    await openRequestInsightsPanel(browser)

    await retry(async () => {
      const selected = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const row = Array.from(
          root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ??
            []
        ).find((candidate) =>
          candidate.textContent?.includes('/products/blue?query=redacted')
        )
        row?.click()
        return row !== undefined
      })
      expect(selected).toBe(true)
    })

    await retry(async () => {
      const details = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const panel = root?.querySelector('.request-insights-details')
        return {
          text: panel?.textContent ?? '',
          paramsLabel:
            panel?.querySelector('.request-insights-params-trigger')
              ?.textContent ?? '',
          fetchOrigins: Array.from(
            panel?.querySelectorAll('.request-insights-fetch-origin') ?? []
          ).map((element) => element.textContent ?? ''),
          fetchTraceLabels: Array.from(
            panel?.querySelectorAll(
              '.request-insights-span-row[data-kind="fetch"] .request-insights-span-label'
            ) ?? []
          ).map((element) => element.textContent ?? ''),
        }
      })

      expect(details.text).toContain('/products/blue?query=redacted')
      expect(details.text).toContain('Route /products/[id]')
      expect(details.paramsLabel).toBe('Params id')
      expect(details.fetchOrigins).toContain('Same origin')
      expect(
        details.fetchTraceLabels.some((label) => label.includes('Same origin'))
      ).toBe(true)
      expect(details.text).not.toContain('Q2_SECRET_SENTINEL')
    })

    const snapshot = (await next
      .fetch('/_next/development/request-insights')
      .then((response) => response.json())) as { requests: RequestInsight[] }
    const request = snapshot.requests.find(
      (candidate) =>
        candidate.url === '/products/blue?query=redacted' &&
        candidate.kind !== 'instant-insights'
    )
    expect(request?.fetches.length).toBeGreaterThan(0)
    const fetchSpans = request!.spans.filter(
      (span) => span.attributes?.['next.span_type'] === 'AppRender.fetch'
    )
    expect(fetchSpans.length).toBeGreaterThan(0)
    expect(
      fetchSpans.every((fetchSpan) =>
        request!.spans.some((span) => span.spanId === fetchSpan.parentSpanId)
      )
    ).toBe(true)

    const requestHeader = await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      const copyButton = root?.querySelector<HTMLButtonElement>(
        '.request-insights-summary button'
      )
      return {
        copyButtonCount:
          root?.querySelectorAll('.request-insights-summary button').length ??
          0,
        copyButtonLabel: copyButton?.getAttribute('aria-label') ?? '',
        text:
          root?.querySelector('.request-insights-summary')?.textContent ?? '',
      }
    })
    expect(requestHeader.copyButtonCount).toBe(1)
    expect(requestHeader.copyButtonLabel).toBe('Copy request path')
    expect(requestHeader.text).not.toContain('Request ID')

    await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      const row = Array.from(
        root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ?? []
      ).find((candidate) =>
        candidate.textContent?.includes('/products/blue?query=redacted')
      )
      const rect = row?.getBoundingClientRect()
      row?.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: rect?.left ?? 0,
          clientY: rect?.top ?? 0,
        })
      )
    })

    await retry(async () => {
      const menu = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const popup = root?.querySelector<HTMLElement>(
          '.request-insights-context-menu'
        )
        const requestIdPreview = popup?.querySelector<HTMLElement>(
          '.request-insights-context-preview code'
        )
        const requestIdStyle = requestIdPreview
          ? getComputedStyle(requestIdPreview)
          : null
        return {
          label: popup?.getAttribute('aria-label') ?? '',
          requestId: requestIdPreview?.textContent?.trim() ?? '',
          requestIdOverflowWrap: requestIdStyle?.overflowWrap ?? '',
          requestIdTitle: requestIdPreview?.title ?? '',
          text: popup?.textContent ?? '',
          width: popup?.getBoundingClientRect().width ?? 0,
        }
      })

      expect(menu.requestId).not.toBe('')
      expect(menu.label).toBe(`Actions for request ${menu.requestId}`)
      expect(menu.requestIdTitle).toBe(menu.requestId)
      expect(menu.requestIdOverflowWrap).toBe('anywhere')
      expect(menu.text).toContain('/products/blue?query=redacted')
      expect(menu.text).toContain('Copy request ID')
      expect(menu.text).toContain('Copy agent prompt')
      expect(menu.text).not.toContain('Copy page-load ID')
      expect(menu.text).not.toContain('Copy request URL')
      expect(menu.text).not.toContain('Copy request JSON')
      expect(menu.width).toBeLessThanOrEqual(260)
    })

    const openedSecondMenu = await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      const rows = Array.from(
        root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ?? []
      )
      const row = rows.find(
        (candidate) =>
          !candidate.textContent?.includes('/products/blue?query=redacted')
      )
      const rect = row?.getBoundingClientRect()
      row?.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: rect?.left ?? 0,
          clientY: rect?.top ?? 0,
        })
      )
      return row !== undefined
    })
    expect(openedSecondMenu).toBe(true)

    const selectedRequestMenu = await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const popups = root?.querySelectorAll<HTMLElement>(
          '.request-insights-context-menu'
        )
        return {
          popupCount: popups?.length ?? 0,
          popupLabel: popups?.[0]?.getAttribute('aria-label') ?? '',
          selectedRequestId:
            popups?.[0]
              ?.querySelector('.request-insights-context-preview code')
              ?.textContent?.trim() ?? '',
        }
      })

      expect(state.popupCount).toBe(1)
      expect(state.selectedRequestId).not.toBe('')
      expect(state.popupLabel).toBe(
        `Actions for request ${state.selectedRequestId}`
      )
      return state
    })
    const selectedRequestId = selectedRequestMenu.selectedRequestId

    const clickedOutsideMenu = await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      const backdrop = root?.querySelector<HTMLElement>(
        '.request-insights-context-backdrop'
      )
      backdrop?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          composed: true,
          pointerType: 'mouse',
        })
      )
      backdrop?.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          composed: true,
        })
      )
      return Boolean(backdrop)
    })
    expect(clickedOutsideMenu).toBe(true)

    await retry(async () => {
      expect(
        await browser.eval(() => {
          const root = document.querySelector('nextjs-portal')?.shadowRoot
          return root?.querySelectorAll('.request-insights-context-menu').length
        })
      ).toBe(0)
    })

    await browser.eval(() => {
      const testWindow = window as typeof window & {
        __requestInsightsCopiedValue?: string
      }
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (value: string) => {
            testWindow.__requestInsightsCopiedValue = value
          },
        },
      })
    })
    const firstSpan = browser
      .locator('nextjs-portal .request-insights-span-row')
      .first()
    await firstSpan.click({ button: 'right' })

    const spanMenu = await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const popup = root?.querySelector<HTMLElement>(
          '.request-insights-context-menu'
        )
        return {
          label: popup?.getAttribute('aria-label') ?? '',
          text: popup?.textContent ?? '',
        }
      })

      expect(state.label).toMatch(/^Actions for span .+/)
      expect(state.text).toContain('Copy span ID')
      expect(state.text).toContain('Copy agent prompt')
      return state
    })
    const spanId = spanMenu.label.slice('Actions for span '.length)

    await browser
      .locator('nextjs-portal .request-insights-context-item')
      .filter({ hasText: 'Copy span ID' })
      .press('Enter')

    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const testWindow = window as typeof window & {
          __requestInsightsCopiedValue?: string
        }
        return {
          copied: testWindow.__requestInsightsCopiedValue,
          popupCount:
            root?.querySelectorAll('.request-insights-context-menu').length ??
            0,
          inspectorOpen: Boolean(
            root?.querySelector('.request-insights-trace-inspector')
          ),
        }
      })
      expect(state.copied).toBe(spanId)
      expect(state.popupCount).toBe(0)
      expect(state.inspectorOpen).toBe(false)
    })

    await firstSpan.click({ button: 'right' })

    await retry(async () => {
      const clicked = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const copyPrompt = Array.from(
          root?.querySelectorAll<HTMLElement>(
            '.request-insights-context-item'
          ) ?? []
        ).find((item) => item.textContent === 'Copy agent prompt')
        copyPrompt?.click()
        return copyPrompt !== undefined
      })
      expect(clicked).toBe(true)
    })

    await retry(async () => {
      const copied = await browser.eval(() => {
        const testWindow = window as typeof window & {
          __requestInsightsCopiedValue?: string
        }
        return testWindow.__requestInsightsCopiedValue ?? ''
      })
      expect(copied).toContain(selectedRequestId)
      expect(copied).toContain(spanId)
    })

    for (const failure of ['unavailable', 'rejected']) {
      await browser.eval((mode: string) => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value:
            mode === 'unavailable'
              ? undefined
              : {
                  writeText: async () => {
                    throw new DOMException(
                      'Permission denied',
                      'NotAllowedError'
                    )
                  },
                },
        })
      }, failure)
      await firstSpan.click({ button: 'right' })
      await browser
        .locator('nextjs-portal .request-insights-context-item')
        .filter({ hasText: 'Copy span ID' })
        .click()
      await retry(async () => {
        const message = await browser
          .elementByCss('.request-insights-copy-error[role="alert"]')
          .text()
        expect(message).toBe(
          failure === 'unavailable'
            ? 'Copy is unavailable. Use HTTPS or localhost.'
            : 'Could not copy. Check browser permissions and try again.'
        )
        expect(
          await browser
            .locator('nextjs-portal .request-insights-context-menu')
            .count()
        ).toBe(0)
      })
    }
  })

  it('shows trace tooltips on hover and clears the preview outside the trace', async () => {
    const browser = await next.browser('/')
    await openRequestInsightsPanel(browser)

    const activeRows = browser.locator(
      'nextjs-portal .request-insights-span-row[data-active="true"]'
    )
    const tooltip = browser.locator(
      'nextjs-portal .request-insights-trace-tooltip'
    )
    await browser
      .locator('nextjs-portal .request-insights-span-row')
      .first()
      .hover()
    await retry(async () => {
      expect(await activeRows.count()).toBe(1)
      expect(await tooltip.isVisible()).toBe(true)
    })

    await browser.locator('nextjs-portal .request-insights-overview').hover()
    await retry(async () => {
      expect(await activeRows.count()).toBe(0)
      expect(await tooltip.isVisible()).toBe(false)
    })

    await browser
      .locator('nextjs-portal .request-insights-span-row')
      .first()
      .hover()
    await retry(async () => {
      expect(await tooltip.isVisible()).toBe(true)
    })
  })

  it('closes span details without closing Request Insights', async () => {
    const browser = await next.browser('/products/blue?tab=details')
    await openRequestInsightsPanel(browser)
    await retry(async () => {
      const selected = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const row = Array.from(
          root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ??
            []
        ).find((candidate) =>
          candidate.textContent?.includes('/products/blue?query=redacted')
        )
        row?.click()
        return row !== undefined
      })
      expect(selected).toBe(true)
    })

    const traceRows = browser.locator(
      'nextjs-portal .request-insights-trace-rows'
    )
    await traceRows.focus()
    await traceRows.press('Enter')
    await retry(async () => {
      const text = await browser.eval(
        () =>
          document
            .querySelector('nextjs-portal')
            ?.shadowRoot?.querySelector('.request-insights-trace-inspector')
            ?.textContent ?? ''
      )
      expect(text).toContain('Span ID')
    })

    await traceRows.press('Escape')
    await retry(async () => {
      expect(
        await browser.hasElementByCss(
          'nextjs-portal .request-insights-trace-inspector'
        )
      ).toBe(false)
      expect(
        await browser.hasElementByCss('nextjs-portal .request-insights-panel')
      ).toBe(true)
    })

    await traceRows.press('Enter')
    await browser.waitForElementByCss('.request-insights-trace-inspector')
    const closeButton = browser.locator(
      'nextjs-portal .request-insights-trace-inspector-close'
    )
    await closeButton.click()
    expect(
      await browser.hasElementByCss(
        'nextjs-portal .request-insights-trace-inspector'
      )
    ).toBe(false)
    expect(
      await browser.eval(
        () =>
          document.querySelector('nextjs-portal')?.shadowRoot?.activeElement
            ?.className
      )
    ).toContain('request-insights-trace-rows')
  })

  it('keeps fetch inspector focus when the matching span arrives', async () => {
    let sendUpdate: ((insight: object) => void) | undefined
    const browser = await next.browser('/', {
      beforePageLoad: async (page) => {
        await page.routeWebSocket(/\/_next\/hmr/, (client) => {
          client.connectToServer()
          sendUpdate = (insight) => {
            client.send(
              JSON.stringify({ type: 'requestInsightsUpdate', insight })
            )
          }
        })
      },
    })
    await openRequestInsightsPanel(browser)

    const request = {
      requestId: 'fetch-inspector-request',
      htmlRequestId: 'fetch-inspector-document',
      kind: 'request',
      source: 'page',
      status: 'ok',
      url: '/fetch-inspector',
      route: '/fetch-inspector',
      startTime: 100,
      durationMs: 30,
    }
    expect(sendUpdate).toBeDefined()
    // A fetch metric is recorded before the corresponding span ends.
    sendUpdate!({
      ...request,
      spanOffset: 0,
      fetchOffset: 0,
      spans: [],
      fetches: [
        {
          index: 1,
          url: 'https://example.com/data',
          startTime: 110,
          durationMs: 10,
        },
      ],
    })
    await browser
      .locator('nextjs-portal .request-insights-row')
      .filter({ hasText: '/fetch-inspector' })
      .click()
    await browser
      .locator('nextjs-portal .request-insights-span-row[data-kind="fetch"]')
      .click()
    const closeButton = browser.locator(
      'nextjs-portal .request-insights-trace-inspector-close'
    )
    await closeButton.focus()

    sendUpdate!({
      ...request,
      spanOffset: 0,
      fetchOffset: 1,
      spans: [
        {
          name: 'fetch',
          spanId: 'fetch-span',
          category: 'nextjs',
          startTime: 110,
          durationMs: 10,
          attributes: {
            'next.span_type': 'AppRender.fetch',
            'next.fetch.idx': 1,
          },
        },
      ],
      fetches: [],
    })
    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const focused = root?.activeElement
        return {
          details: root?.querySelector('.request-insights-trace-inspector')
            ?.textContent,
          closeButtonFocused: focused?.matches(
            '.request-insights-trace-inspector-close'
          ),
        }
      })
      expect(state.details).toContain('fetch-span')
      expect(state.closeButtonFocused).toBe(true)
    })
    // Send Escape without focusing a locator first.
    await browser.keydown('Escape').keyup('Escape')
    expect(
      await browser.hasElementByCss(
        'nextjs-portal .request-insights-trace-inspector'
      )
    ).toBe(false)
    expect(
      await browser.hasElementByCss('nextjs-portal .request-insights-panel')
    ).toBe(true)
  })

  it('keeps trace inspection anchored while the panel is resized', async () => {
    const browser = await next.browser('/products/blue?tab=details')
    await openRequestInsightsPanel(browser)

    await retry(async () => {
      const selected = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const row = Array.from(
          root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ??
            []
        ).find((candidate) =>
          candidate.textContent?.includes('/products/blue?query=redacted')
        )
        row?.click()
        return row !== undefined
      })
      expect(selected).toBe(true)
    })

    await browser
      .locator('nextjs-portal .request-insights-span-row')
      .first()
      .hover()
    await browser.locator('nextjs-portal .request-insights-trace-rows').focus()

    const readTraceState = () =>
      browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const panel = root?.querySelector<HTMLElement>(
          '.request-insights-panel-container'
        )
        const listbox = root?.querySelector<HTMLElement>(
          '.request-insights-trace-rows'
        )
        const activeDescendant = listbox?.getAttribute('aria-activedescendant')
        const activeRow = listbox?.querySelector<HTMLElement>(
          '.request-insights-span-row[data-active="true"]'
        )
        const firstRow = listbox?.querySelector<HTMLElement>(
          '.request-insights-span-row'
        )
        const tooltip = root?.querySelector<HTMLElement>(
          '.request-insights-trace-tooltip'
        )
        const panelRect = panel?.getBoundingClientRect()
        const rowRect = activeRow?.getBoundingClientRect()
        const tooltipRect = tooltip?.getBoundingClientRect()

        return {
          activeDescendant,
          activeRowId: activeRow?.id ?? null,
          activeTraceItemId: activeRow?.dataset.traceItemId ?? null,
          firstRowId: firstRow?.id ?? null,
          activeLabel: activeRow?.getAttribute('aria-label') ?? null,
          focused: root?.activeElement === listbox,
          horizontalOverlap:
            !!rowRect &&
            !!tooltipRect &&
            tooltipRect.right >= rowRect.left &&
            tooltipRect.left <= rowRect.right,
          tooltipLabel: tooltip?.textContent?.trim() ?? null,
          tooltipNearPanel:
            !!panelRect &&
            !!tooltipRect &&
            tooltipRect.right >= panelRect.left - 100 &&
            tooltipRect.left <= panelRect.right + 100 &&
            tooltipRect.bottom >= panelRect.top - 100 &&
            tooltipRect.top <= panelRect.bottom + 100,
          verticalGap:
            rowRect && tooltipRect
              ? Math.min(
                  Math.abs(tooltipRect.bottom - rowRect.top),
                  Math.abs(tooltipRect.top - rowRect.bottom)
                )
              : Number.POSITIVE_INFINITY,
        }
      })

    const expectAnchoredTrace = async (expectedTraceItemId?: string | null) =>
      retry(async () => {
        const state = await readTraceState()
        expect(state.activeDescendant).toEqual(expect.any(String))
        if (expectedTraceItemId !== undefined) {
          expect(state.activeTraceItemId).toBe(expectedTraceItemId)
        }
        expect(state.activeRowId).toBe(state.activeDescendant)
        expect(state.activeLabel).toBe(state.tooltipLabel)
        expect(state.focused).toBe(true)
        expect(state.horizontalOverlap).toBe(true)
        expect(state.tooltipNearPanel).toBe(true)
        expect(state.verticalGap).toBeLessThan(160)
        return state
      })

    const initialState = await expectAnchoredTrace()

    await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      root
        ?.querySelector<HTMLElement>('.request-insights-trace-rows')
        ?.dispatchEvent(
          new KeyboardEvent('keydown', {
            altKey: true,
            bubbles: true,
            key: 'ArrowDown',
          })
        )
    })
    expect((await readTraceState()).activeTraceItemId).toBe(
      initialState.activeTraceItemId
    )

    await browser.keydown('ArrowDown')
    await browser.keyup('ArrowDown')

    const nextState = await retry(async () => {
      const state = await readTraceState()
      expect(state.activeTraceItemId).not.toBe(initialState.activeTraceItemId)
      return state
    })
    await expectAnchoredTrace(nextState.activeTraceItemId)

    const columnCountAtPanelWidth = async (width: number): Promise<number> => {
      return await browser.eval(`(() => {
        const root = document.querySelector('nextjs-portal').shadowRoot
        const panelContainer = root.querySelector('.dynamic-panel-container')
        panelContainer.style.width = '${width}px'
        const panel = root.querySelector('.request-insights-panel')
        return getComputedStyle(panel).gridTemplateColumns.split(' ').length
      })()`)
    }

    await retry(async () => {
      expect(await columnCountAtPanelWidth(760)).toBe(2)
    })
    await expectAnchoredTrace()
    await retry(async () => {
      expect(await columnCountAtPanelWidth(560)).toBe(1)
    })
    await expectAnchoredTrace()
    await retry(async () => {
      expect(await columnCountAtPanelWidth(760)).toBe(2)
    })
    await expectAnchoredTrace()

    await browser
      .locator('nextjs-portal .request-insights-row[aria-label^="/api/source"]')
      .first()
      .click()

    await retry(async () => {
      const selection = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const row = Array.from(
          root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ??
            []
        ).find((candidate) => candidate.textContent?.includes('/api/source'))
        return {
          found: row !== undefined,
          selected: row?.dataset.selected,
          title: root
            ?.querySelector<HTMLElement>('.request-insights-title')
            ?.textContent?.trim(),
          activeRowId: root?.querySelector<HTMLElement>(
            '.request-insights-span-row[data-active="true"]'
          )?.id,
          firstRowId: root?.querySelector<HTMLElement>(
            '.request-insights-span-row'
          )?.id,
        }
      })
      expect(selection.found).toBe(true)
      expect(selection.selected).toBe('true')
      expect(selection.title).toBe('/api/source?query=redacted')
      expect(selection.firstRowId).toEqual(expect.any(String))
      expect(selection.activeRowId).toBeUndefined()
    })

    await browser
      .locator('nextjs-portal .request-insights-span-row')
      .first()
      .hover()
    await browser.locator('nextjs-portal .request-insights-trace-rows').focus()

    const switchedState = await expectAnchoredTrace()
    expect(switchedState.activeDescendant).toBe(switchedState.firstRowId)
  })
})
