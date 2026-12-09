import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('suspense-layout-shift-warning', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // A warning is printed 200ms after its reveal, and waits up to a second more
  // for its source line. A marker the page logs later than that follows any
  // warning in the output, so once the marker is there every warning the page
  // was going to print is there too.
  const settled = async (
    browser: Awaited<ReturnType<typeof next.browser>>,
    outputIndex: number
  ) => {
    const marker = `layout-shift-settled-${outputIndex}-${Date.now()}`
    await browser.eval(
      `setTimeout(() => console.warn(${JSON.stringify(marker)}), 1500)`
    )
    await retry(() => {
      expect(next.cliOutput.slice(outputIndex)).toContain(marker)
    })
  }

  const warnings = (output: string) =>
    output.split('\n').filter((line) => line.includes('Suspense layout shift'))

  it('warns when the content is a different height than the fallback and moves what follows', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/shift')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'Fallback <ul.fallback> in <main> 600px → 200px, replaced by <ul#rows>. <footer#footer> moved 400px up.'
    )
    // Names the component that renders the boundary and the line it is on.
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toMatch(
      /Suspense layout shift in <Page> \(app\/shift\/page\.tsx:\d+\)\./
    )
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'https://nextjs.org/docs/app/guides/streaming#debug-layout-shifts'
    )
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).not.toContain(
      'agent-browser react suspense'
    )
  })

  it('measures a fallback and content wrapped in display: contents', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/display-contents')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'Fallback <div.slot> in <main> 600px → 200px, replaced by <div>. <footer#footer> moved 400px up.'
    )
  })

  it('names the nearest element that moved, not one further down the page', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/nearest')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      '<p#note> moved 400px up.'
    )
  })

  it('names an element without an id by its data-testid', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/test-id')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'Fallback <div[data-testid="spinner"]> in <div[data-testid="sidebar"]> 200px → 100px, replaced by <ul#rows>. <div[data-testid="links"]> moved 100px up.'
    )
  })

  it('only scores browser records that match the measured reveal', async () => {
    const outputIndex = next.cliOutput.length
    await next.browser('/shift', {
      async beforePageLoad(page) {
        await page.addInitScript(() => {
          window.PerformanceObserver = class extends PerformanceObserver {
            constructor(callback: PerformanceObserverCallback) {
              super(callback)
              const observe = this.observe.bind(this)
              this.observe = (options) => {
                if (options.type !== 'layout-shift') {
                  observe(options)
                  return
                }
                const observer = new MutationObserver(() => {
                  const rows = document.querySelector('#rows')
                  const footer = document.querySelector('#footer')
                  if (!rows?.getClientRects().length || !footer) return
                  observer.disconnect()
                  setTimeout(() => {
                    const now = performance.now()
                    const shift = (
                      node: Element,
                      value: number,
                      startTime: number,
                      top: number
                    ) => ({
                      name: '',
                      entryType: 'layout-shift',
                      duration: 0,
                      startTime,
                      value,
                      hadRecentInput: false,
                      sources: [
                        {
                          node,
                          previousRect: new DOMRect(0, 600, 100, 20),
                          currentRect: new DOMRect(0, top, 100, 20),
                        },
                      ],
                      toJSON: () => ({}),
                    })
                    const entries = [
                      shift(footer, 0.25, now - 1000, 200),
                      shift(rows, 0.25, now, 200),
                      shift(footer, 0.25, now, 300),
                      shift(footer, 0.125, now, 200),
                    ]
                    callback(
                      {
                        getEntries: () => entries,
                        getEntriesByType: (type) =>
                          entries.filter((entry) => entry.entryType === type),
                        getEntriesByName: (name) =>
                          entries.filter((entry) => entry.name === name),
                      },
                      this
                    )
                  }, 0)
                })
                observer.observe(document, { childList: true, subtree: true })
              }
            }
          }
        })
      },
    })

    await retry(() => {
      const lines = warnings(next.cliOutput.slice(outputIndex))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain(
        '<footer#footer> moved 400px up. Browser shift score 0.125.'
      )
    })
  })

  it('reports the first boundaries of a list in full and counts the rest', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/list')
    await browser.waitForElementByCss('#stock-3')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(3)
    })
    const lines = warnings(next.cliOutput.slice(outputIndex))
    expect(lines[0]).toContain(
      'Fallback <p.stock> in <article> 20px → 40px, replaced by <p#stock-1>.'
    )
    expect(lines[1]).toContain(
      'Fallback <p.stock> in <article> 20px → 40px, replaced by <p#stock-2>.'
    )
    expect(lines[2]).toContain(
      '1 other boundary with fallback <p.stock> in <article> also changed height, 20px → 40px.'
    )
    // The three were revealed in one frame, which the browser scores once.
    for (const line of lines) {
      expect(line).not.toContain('Browser shift score')
    }
  })

  it('does not measure boundaries that are still loading', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/many', {
      async beforePageLoad(page) {
        await page.addInitScript(() => {
          let reads = 0
          const read = Element.prototype.getBoundingClientRect
          Element.prototype.getBoundingClientRect = function () {
            reads++
            return read.call(this)
          }
          Object.defineProperty(window, '__rectReads', { get: () => reads })
        })
      },
    })
    await browser.waitForElementByCss('#row-99')

    // Measuring every pending fallback on every change to the document reads
    // several hundred thousand rectangles for these 100 rows. A slow machine
    // streams the rows in more pieces, which has read just over 100,000.
    const reads = await browser.eval('window.__rectReads')
    expect(reads).toBeGreaterThan(0)
    expect(reads).toBeLessThan(200 * 1000)

    // A hundred rows are a few lines, not a hundred.
    await retry(() => {
      const lines = warnings(next.cliOutput.slice(outputIndex))
      const counted = lines
        .map((line) => /(\d+) other boundar/.exec(line))
        .reduce((sum, found) => sum + (found ? Number(found[1]) : 0), 0)
      // Rows revealed in one frame can hide each other's movement, so not
      // every row is reported. How many are depends on how the browser groups
      // the reveals.
      expect(counted).toBeGreaterThan(20)
      expect(lines.length).toBeLessThan(10)
      expect(lines[lines.length - 1]).toContain(
        'with fallback <div.row> in <main> also changed height, 20px → 40px.'
      )
    })
  })

  it('does not count the follower margin when the fallback took no space', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/empty')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'Fallback in <main> 0px → 200px, replaced by <ul#rows>. <footer#footer> moved 200px down.'
    )
  })

  it('names a fallback that is only text by its text', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/text')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toMatch(
      /Fallback "Loading rows…" in <main> \d+px → 200px, replaced by <ul#rows>\./
    )
  })

  it('warns when a fallback collapses because the content renders nothing', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/content-empty')
    await browser.waitForElementByCss('#footer')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'Fallback <ul.fallback> in <main> 300px → 0px. <footer#footer> moved 300px up.'
    )
    // No content is left to ask React about, so the boundary's marker is.
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toMatch(
      /Suspense layout shift in <Page> \(app\/content-empty\/page\.tsx:\d+\)\./
    )
  })

  it('names the moved content rather than a preceding fixed or sticky element', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/positioned')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      '<footer#footer> moved 400px up.'
    )
  })

  it('reports a height change without blaming the boundary for opposite page movement', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/mixed-movement')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      const lines = warnings(next.cliOutput.slice(outputIndex))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain(
        'Fallback <ul.fallback> in <main.mixed-movement> 100px → 200px, replaced by <ul#rows>.'
      )
      expect(lines[0]).toContain(
        'Could not isolate this boundary’s effect on nearby movement.'
      )
      expect(lines[0]).not.toContain('<footer#footer>')
      expect(lines[0]).not.toContain('Browser shift score')
      expect(lines[0]).toContain('agent-browser react suspense --json')
    })
  })

  it('does not warn when the fallback has the height of the content', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/steady')
    await browser.waitForElementByCss('#rows')
    await settled(browser, outputIndex)

    expect(warnings(next.cliOutput.slice(outputIndex))).toEqual([])
  })

  it('does not warn when next/dynamic with ssr: false replaces a loading component of the same height', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/dynamic-no-ssr-steady')
    await browser.waitForElementByCss('#rows')
    await settled(browser, outputIndex)

    expect(warnings(next.cliOutput.slice(outputIndex))).toEqual([])
  })
  // An empty fallback is not what the warning is about: it warns when
  // something after the boundary moves, and stays quiet when nothing does.
  it.each([
    ['its space is reserved', '/null-reserved', '#rows'],
    ['its content takes no space', '/null-hidden', '#tracking'],
    ['its content is positioned out of the flow', '/null-overlay', '#rows'],
  ])(
    'does not warn for an empty fallback when %s',
    async (_name, path, revealed) => {
      const outputIndex = next.cliOutput.length
      const browser = await next.browser(path)
      await retry(async () => {
        expect(
          await browser.eval(`document.querySelector('${revealed}') !== null`)
        ).toBe(true)
      })
      await settled(browser, outputIndex)

      expect(warnings(next.cliOutput.slice(outputIndex))).toEqual([])
    }
  )
  // A fallback replaced by a nested fallback, then by the content. Each step
  // is compared on its own; the sequence itself is not reported.
  it('does not warn for consecutive fallbacks of the same height', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/nested')
    await browser.waitForElementByCss('#rows')
    await settled(browser, outputIndex)

    expect(warnings(next.cliOutput.slice(outputIndex))).toEqual([])
  })

  it('warns for each step of consecutive fallbacks that changes height', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/nested-shift')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(2)
    })
    const lines = warnings(next.cliOutput.slice(outputIndex))
    expect(lines[0]).toContain(
      'Fallback <ul.fallback> in <main> 100px → 300px, replaced by <ul.fallback>. <footer#footer> moved 200px down.'
    )
    expect(lines[1]).toContain(
      'Fallback <ul.fallback> in <main> 300px → 200px, replaced by <ul#rows>. <footer#footer> moved 100px up.'
    )
  })
  it('does not give one reveal the score of a frame it shares with another', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/two-heights')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(2)
    })
    const lines = warnings(next.cliOutput.slice(outputIndex))
    expect(lines.join('\n')).toContain(
      'Fallback <ul.fallback> in <main> 100px → 200px'
    )
    expect(lines.join('\n')).toContain(
      'Fallback <ul.fallback> in <main> 100px → 300px'
    )
    // The footer moved 300px, the sum of both reveals. Neither caused it alone.
    expect(lines.join('\n')).not.toContain('moved 300px')
    for (const line of lines) {
      expect(line).not.toContain('Browser shift score')
    }
  })

  // The tests below load a boundary the server sends as client-rendered
  // (`<!--$!-->`). React renders it in the browser when the page hydrates, and
  // leaves no marker around what it renders.

  // React renders the `loading` component again in place of the server's, and
  // the rows replace that. The 600px fallback and 200px rows are those of
  // /shift, and the footer moves the same 400px.
  it('warns when next/dynamic with ssr: false replaces a loading component of a different height', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/dynamic-no-ssr')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      '<footer#footer> moved 400px up.'
    )
  })

  // Without a `loading` component nothing is in the boundary until the rows
  // are, as with the empty fallback of /empty.
  it('warns when next/dynamic with ssr: false and no loading component moves what follows', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/dynamic-no-ssr-no-loading')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'Fallback in <main> 0px → 200px, replaced by <ul#rows>. <footer#footer> moved 200px down.'
    )
  })

  // A component that throws while rendering on the server leaves the same
  // client-rendered boundary, and its content arrives with hydration.
  it('warns when content that failed to render on the server replaces the fallback in the browser', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/server-throw')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      '<footer#footer> moved 400px up.'
    )
  })

  it('does not warn about a client-rendered boundary the app allows with data-nextjs-allow-layout-shift', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/dynamic-no-ssr-allowed')
    await browser.waitForElementByCss('#rows')
    await settled(browser, outputIndex)

    expect(warnings(next.cliOutput.slice(outputIndex))).toEqual([])
  })

  // What React renders for a client-rendered boundary is found between the
  // siblings its markers had. Two such boundaries with nothing between them
  // are each other's sibling, and React replaces both, so neither is found.
  // @gate FIXME
  it('warns for client-rendered boundaries that have nothing between them', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/dynamic-no-ssr-adjacent')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(
        warnings(next.cliOutput.slice(outputIndex)).length
      ).toBeGreaterThan(0)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'Fallback <div.fallback> in <main> 600px → 200px'
    )
  })

  it('does not warn about a shift the app allows with data-nextjs-allow-layout-shift', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/allowed')
    await browser.waitForElementByCss('#rows')
    await settled(browser, outputIndex)

    // Three boundaries change height. One is allowed on its fallback and one
    // on the section around it.
    const found = warnings(next.cliOutput.slice(outputIndex))
    expect(found).toHaveLength(1)
    expect(found[0]).toContain('Fallback <div#not-allowed> in <main>')
  })

  it('counts boundaries past the page limit together when each row has its own id', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/ids')
    await browser.waitForElementByCss('#row-13')
    await settled(browser, outputIndex)

    // No two of the fourteen rows share a fallback and a parent, so none is
    // counted with another. Ten are reported in full and the rest in one line.
    // Which ten depends on the order the rows are revealed in. Rows revealed
    // in one frame can hide each other's movement, so the line counts up to
    // four.
    const lines = warnings(next.cliOutput.slice(outputIndex))
    expect(lines).toHaveLength(11)
    const full = lines
      .map((line) => /Fallback <div\.row> in <div#(item-\d+)>/.exec(line))
      .flatMap((found) => (found ? [found[1]] : []))
    expect(new Set(full).size).toBe(10)
    const counted = lines.filter((line) => line.includes(' other boundar'))
    expect(counted).toHaveLength(1)
    expect(counted[0]).toMatch(
      /Suspense layout shift\. [1-4] other boundar(y|ies) also changed height, 20px → 40px\./
    )
  })

  it('keeps warning after a console.warn that throws', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/list', {
      async beforePageLoad(page) {
        await page.addInitScript(() => {
          let thrown = false
          const warn = console.warn
          console.warn = function (...args) {
            if (
              !thrown &&
              String(args[0]).startsWith('Suspense layout shift')
            ) {
              thrown = true
              throw new Error('reporter failed')
            }
            return warn.apply(this, args)
          }
        })
      },
    })
    await browser.waitForElementByCss('#stock-3')
    await settled(browser, outputIndex)

    // The terminal receives a warning before the browser's console.warn
    // runs, so it has all three lines. Without the recovery, the lines after
    // the error would not be printed.
    const lines = warnings(next.cliOutput.slice(outputIndex))
    expect(lines).toHaveLength(3)
    expect(lines[2]).toContain('1 other boundary with fallback <p.stock>')
  })
})
