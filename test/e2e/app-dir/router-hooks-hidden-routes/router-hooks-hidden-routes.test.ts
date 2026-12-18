import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Declared by the fixture's `components/probe.tsx`, which the root tsconfig
// doesn't include; the test reads the same global in the browser.
declare global {
  interface Window {
    __probeCounts?: Record<string, { calls: number; renders: number }>
  }
}

type ProbeState = {
  label: string
  hidden: boolean
  segmentParams: Record<string, string>
  params: Record<string, string>
  pathname: string
  search: string
  calls: number
  renders: number
}

// With Cache Components, every layout slot keeps up to 3 recently active
// segments mounted, the inactive ones inside `<Activity mode="hidden">`.
// These tests document what `useParams()`, `usePathname()` and
// `useSearchParams()` return inside those hidden trees, and which trees
// re-render on each navigation.
//
// Today, the hooks read router-wide contexts, so hidden trees re-render and
// commit with the active route's values, while the segment's own params (from
// the server) still describe the hidden route. They should probably reflect
// the navigation state of the hidden route instead (`params` equal to
// `segmentParams`, `pathname` and search params equal to the URL the route was
// last shown at), and hidden trees should not re-render.
//
// Hidden routes (`<Activity mode="hidden">`) are only kept with Cache
// Components.
// @force-gate cacheComponents
describe('router-hooks-hidden-routes', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  type Browser = Awaited<ReturnType<typeof next.browser>>

  async function readProbes(browser: Browser): Promise<ProbeState[]> {
    const probes: ProbeState[] = await browser.eval(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-probe]')).map(
        (el) => ({
          label: el.dataset.probe!,
          hidden: !el.checkVisibility(),
          segmentParams: JSON.parse(el.dataset.segmentParams!),
          params: JSON.parse(el.dataset.params!),
          pathname: el.dataset.pathname!,
          search: el.dataset.search!,
          ...(window.__probeCounts?.[
            `${el.dataset.probe}:${el.dataset.segmentParams}`
          ] ?? { calls: 0, renders: 0 }),
        })
      )
    )
    const key = (p: ProbeState) =>
      `${p.hidden}:${p.label}:${JSON.stringify(p.segmentParams)}`
    return probes.sort((a, b) => key(a).localeCompare(key(b)))
  }

  // Probes without their counts, for comparing the rendered values.
  async function readValues(browser: Browser) {
    return (await readProbes(browser)).map(
      ({ calls, renders, ...rest }) => rest
    )
  }

  // Hidden trees render at the lowest priority. Wait for the browser to be idle
  // so that pending hidden renders have finished before counts are compared.
  async function waitForIdle(browser: Browser) {
    for (let i = 0; i < 2; i++) {
      await browser.eval(
        () => new Promise((resolve) => requestIdleCallback(resolve))
      )
    }
  }

  function probeName(p: ProbeState) {
    return `${p.label} ${Object.values(p.segmentParams).join('/')}`.trim()
  }

  // For each probe that existed before and after a navigation, what React did
  // with it in between:
  // - 'none': not called.
  // - 'bailout': called, but the values it read were unchanged, so React
  //   discarded the result and didn't render its children.
  // - 'render': re-rendered.
  // Probes that mounted during the navigation are left out.
  function rerendered(before: ProbeState[], after: ProbeState[]) {
    const result: Record<string, 'none' | 'bailout' | 'render'> = {}
    for (const p of after) {
      const prev = before.find((b) => probeName(b) === probeName(p))
      if (prev) {
        result[probeName(p)] =
          p.renders > prev.renders
            ? 'render'
            : p.calls > prev.calls
              ? 'bailout'
              : 'none'
      }
    }
    return result
  }

  it('hidden routes see the active route params and pathname', async () => {
    const browser = await next.browser('/acme/a')
    await waitForIdle(browser)
    const initial = await readProbes(browser)

    // /acme/a → /acme/b: the team layout stays visible, and project page `a`
    // is hidden in the team layout's `children` slot.
    await browser.elementByCss('a[href="/acme/b"]').click()
    await retry(async () => {
      expect(await readValues(browser)).toEqual([
        {
          label: 'project-page',
          hidden: false,
          segmentParams: { team: 'acme', project: 'b' },
          params: { team: 'acme', project: 'b' },
          pathname: '/acme/b',
          search: '',
        },
        {
          label: 'team-layout',
          hidden: false,
          segmentParams: { team: 'acme' },
          params: { team: 'acme', project: 'b' },
          pathname: '/acme/b',
          search: '',
        },
        {
          label: 'project-page',
          hidden: true,
          segmentParams: { team: 'acme', project: 'a' },
          // TODO: should be { team: 'acme', project: 'a' }, '/acme/a' and ''.
          params: { team: 'acme', project: 'b' },
          pathname: '/acme/b',
          search: '',
        },
      ])
    })
    await waitForIdle(browser)
    let onB: ProbeState[] = []
    await retry(async () => {
      onB = await readProbes(browser)
      expect(rerendered(initial, onB)).toEqual({
        // Visible, and its params changed.
        'team-layout acme': 'render',
        // TODO: hidden, should not re-render.
        'project-page acme/a': 'render',
      })
    })

    // /acme/b → /account: the whole `[team]` subtree is hidden in the root
    // slot, including the project pages hidden inside it.
    await browser.elementByCss('a[href="/account"]').click()
    await retry(async () => {
      expect(await readValues(browser)).toEqual([
        {
          label: 'account-page',
          hidden: false,
          segmentParams: {},
          params: {},
          pathname: '/account',
          search: '',
        },
        {
          label: 'project-page',
          hidden: true,
          segmentParams: { team: 'acme', project: 'a' },
          // TODO: should be { team: 'acme', project: 'a' }, '/acme/a' and ''.
          params: {},
          pathname: '/account',
          search: '',
        },
        {
          label: 'project-page',
          hidden: true,
          segmentParams: { team: 'acme', project: 'b' },
          // TODO: should be { team: 'acme', project: 'b' }, '/acme/b' and ''.
          params: {},
          pathname: '/account',
          search: '',
        },
        {
          label: 'team-layout',
          hidden: true,
          segmentParams: { team: 'acme' },
          // TODO: should be { team: 'acme', project: 'b' }, '/acme/b' and ''.
          params: {},
          pathname: '/account',
          search: '',
        },
      ])
    })
    await waitForIdle(browser)
    let onAccount: ProbeState[] = []
    await retry(async () => {
      onAccount = await readProbes(browser)
      expect(rerendered(onB, onAccount)).toEqual({
        // TODO: hidden, should not re-render.
        'team-layout acme': 'render',
        'project-page acme/a': 'render',
        'project-page acme/b': 'render',
      })
    })

    // Back to /acme/b: the team subtree is visible again, and the account page
    // is now hidden.
    await browser.back()
    await retry(async () => {
      expect(await readValues(browser)).toEqual([
        {
          label: 'project-page',
          hidden: false,
          segmentParams: { team: 'acme', project: 'b' },
          params: { team: 'acme', project: 'b' },
          pathname: '/acme/b',
          search: '',
        },
        {
          label: 'team-layout',
          hidden: false,
          segmentParams: { team: 'acme' },
          params: { team: 'acme', project: 'b' },
          pathname: '/acme/b',
          search: '',
        },
        {
          label: 'account-page',
          hidden: true,
          segmentParams: {},
          // TODO: should be {}, '/account' and ''.
          params: { team: 'acme', project: 'b' },
          pathname: '/acme/b',
          search: '',
        },
        {
          label: 'project-page',
          hidden: true,
          segmentParams: { team: 'acme', project: 'a' },
          // TODO: should be { team: 'acme', project: 'a' }, '/acme/a' and ''.
          params: { team: 'acme', project: 'b' },
          pathname: '/acme/b',
          search: '',
        },
      ])
    })
    await waitForIdle(browser)
    let backOnB: ProbeState[] = []
    await retry(async () => {
      backOnB = await readProbes(browser)
      expect(rerendered(onAccount, backOnB)).toEqual({
        // TODO: the account page is hidden, and the team subtree shows the
        // same values as when it was hidden. None of these should re-render.
        'account-page': 'render',
        'team-layout acme': 'render',
        'project-page acme/a': 'render',
        'project-page acme/b': 'render',
      })
    })

    // /acme/b → /acme/a?x=1: project page `a` is shown again, but with
    // different search params than it was hidden with, so it re-renders.
    await browser.elementByCss('a[href="/acme/a?x=1"]').click()
    await retry(async () => {
      expect(await readValues(browser)).toEqual([
        {
          label: 'project-page',
          hidden: false,
          segmentParams: { team: 'acme', project: 'a' },
          params: { team: 'acme', project: 'a' },
          pathname: '/acme/a',
          search: 'x=1',
        },
        {
          label: 'team-layout',
          hidden: false,
          segmentParams: { team: 'acme' },
          params: { team: 'acme', project: 'a' },
          pathname: '/acme/a',
          search: 'x=1',
        },
        {
          label: 'account-page',
          hidden: true,
          segmentParams: {},
          // TODO: should be {}, '/account' and ''.
          params: { team: 'acme', project: 'a' },
          pathname: '/acme/a',
          search: 'x=1',
        },
        {
          label: 'project-page',
          hidden: true,
          segmentParams: { team: 'acme', project: 'b' },
          // TODO: should be { team: 'acme', project: 'b' }, '/acme/b' and ''.
          params: { team: 'acme', project: 'a' },
          pathname: '/acme/a',
          search: 'x=1',
        },
      ])
    })
    await waitForIdle(browser)
    let onAWithSearch: ProbeState[] = []
    await retry(async () => {
      onAWithSearch = await readProbes(browser)
      expect(rerendered(backOnB, onAWithSearch)).toEqual({
        // Shown again with different values.
        'project-page acme/a': 'render',
        'team-layout acme': 'render',
        // TODO: hidden, should not re-render.
        'account-page': 'render',
        'project-page acme/b': 'render',
      })
    })

    // Back to /acme/b: project page `a` is hidden with its search params, and
    // `b` is shown again with the values it was hidden with. (A link click
    // would refetch the page in dev and re-render it with new elements.)
    await browser.back()
    await retry(async () => {
      expect(await readValues(browser)).toEqual([
        {
          label: 'project-page',
          hidden: false,
          segmentParams: { team: 'acme', project: 'b' },
          params: { team: 'acme', project: 'b' },
          pathname: '/acme/b',
          search: '',
        },
        {
          label: 'team-layout',
          hidden: false,
          segmentParams: { team: 'acme' },
          params: { team: 'acme', project: 'b' },
          pathname: '/acme/b',
          search: '',
        },
        {
          label: 'account-page',
          hidden: true,
          segmentParams: {},
          // TODO: should be {}, '/account' and ''.
          params: { team: 'acme', project: 'b' },
          pathname: '/acme/b',
          search: '',
        },
        {
          label: 'project-page',
          hidden: true,
          segmentParams: { team: 'acme', project: 'a' },
          // TODO: should be { team: 'acme', project: 'a' }, '/acme/a' and 'x=1'.
          params: { team: 'acme', project: 'b' },
          pathname: '/acme/b',
          search: '',
        },
      ])
    })
    await waitForIdle(browser)
    await retry(async () => {
      expect(rerendered(onAWithSearch, await readProbes(browser))).toEqual({
        // TODO: shown again with the values it was hidden with, should not
        // re-render.
        'project-page acme/b': 'render',
        'team-layout acme': 'render',
        // TODO: hidden, should not re-render.
        'account-page': 'render',
        'project-page acme/a': 'render',
      })
    })
  })

  // The visible throwers (`thrower:<project>:<action>`) and boundary fallbacks
  // (`boundary:<name>`).
  async function readBoundaryMarkers(browser: Browser): Promise<string[]> {
    const markers: string[] = await browser.eval(() =>
      Array.from(
        document.querySelectorAll<HTMLElement>('[data-thrower],[data-boundary]')
      )
        .filter((el) => el.checkVisibility())
        .map((el) =>
          el.dataset.thrower !== undefined
            ? `thrower:${el.dataset.thrower}`
            : `boundary:${el.dataset.boundary}`
        )
    )
    return markers.sort()
  }

  const actions = ['error', 'not-found', 'catch-error']

  function throwers(project: string) {
    return actions.map((action) => `thrower:${project}:${action}`).sort()
  }

  // The markers shown after triggering each boundary on project page `a`.
  const boundaries = [
    { action: 'error', fallback: ['boundary:error'] },
    { action: 'not-found', fallback: ['boundary:not-found'] },
    {
      action: 'catch-error',
      // `catchError()` only replaces its own children.
      fallback: [
        'boundary:catch-error',
        'thrower:a:error',
        'thrower:a:not-found',
      ],
    },
  ]

  // `error.js`, `not-found.js` and `catchError()` boundaries reset when the
  // pathname changes. A hidden route sees the active route's pathname, so its
  // boundaries reset while it is hidden, and the route is shown without its
  // fallback when navigating back to it.
  describe.each([
    {
      away: '/acme/b',
      hides: 'the project page',
      awayMarkers: throwers('b'),
    },
    {
      away: '/account',
      hides: 'the team layout',
      awayMarkers: [],
    },
  ])('navigating to $away, which hides $hides', ({ away, awayMarkers }) => {
    for (const { action, fallback } of boundaries) {
      it(`resets the ${action} boundary`, async () => {
        const browser = await next.browser('/acme/a')
        await waitForIdle(browser)
        expect(await readBoundaryMarkers(browser)).toEqual(throwers('a'))

        await browser.elementByCss(`[data-thrower="a:${action}"]`).click()
        await retry(async () => {
          expect(await readBoundaryMarkers(browser)).toEqual(fallback)
        })

        await browser.elementByCss(`a[href="${away}"]`).click()
        await retry(async () => {
          expect(new URL(await browser.url()).pathname).toBe(away)
          expect(await readBoundaryMarkers(browser)).toEqual(awayMarkers)
        })
        // Let the hidden route render with the pathname of the active route.
        await waitForIdle(browser)

        await browser.elementByCss('a[href="/acme/a"]').click()
        await retry(async () => {
          expect(new URL(await browser.url()).pathname).toBe('/acme/a')
          expect(await readBoundaryMarkers(browser)).toEqual(throwers('a'))
        })
      })
    }

    // Hidden routes render at the lowest priority, after the navigation that
    // hides them commits. When navigating back before that render, the
    // boundaries never see the pathname of the `away` route, so they don't
    // reset.
    // TODO: the boundaries should reset here too.
    for (const { action, fallback } of boundaries) {
      it(`keeps the ${action} boundary fallback when navigating back right away`, async () => {
        const browser = await next.browser('/acme/a')
        await waitForIdle(browser)
        expect(await readBoundaryMarkers(browser)).toEqual(throwers('a'))

        await browser.elementByCss(`[data-thrower="a:${action}"]`).click()
        await retry(async () => {
          expect(await readBoundaryMarkers(browser)).toEqual(fallback)
        })

        // Click the link back from a mutation observer, which runs right
        // after the commit that shows the `away` route, before React gets to
        // render the hidden route.
        const shown: string[] = await browser.eval(
          (away: string) =>
            new Promise<string[]>((resolve) => {
              const observer = new MutationObserver(() => {
                if (location.pathname !== away) {
                  return
                }
                observer.disconnect()
                // The visible markers, to check that `away` was shown.
                const markers = Array.from(
                  document.querySelectorAll<HTMLElement>(
                    '[data-thrower],[data-boundary]'
                  )
                )
                  .filter((el) => el.checkVisibility())
                  .map((el) =>
                    el.dataset.thrower !== undefined
                      ? `thrower:${el.dataset.thrower}`
                      : `boundary:${el.dataset.boundary}`
                  )
                document
                  .querySelector<HTMLElement>('a[href="/acme/a"]')!
                  .click()
                resolve(markers.sort())
              })
              observer.observe(document.body, {
                subtree: true,
                childList: true,
                attributes: true,
              })
              document.querySelector<HTMLElement>(`a[href="${away}"]`)!.click()
            }),
          away
        )
        expect(shown).toEqual(awayMarkers)

        await retry(async () => {
          expect(new URL(await browser.url()).pathname).toBe('/acme/a')
        })
        await waitForIdle(browser)
        // TODO: should be `throwers('a')`.
        expect(await readBoundaryMarkers(browser)).toEqual(fallback)
      })
    }
  })
})
