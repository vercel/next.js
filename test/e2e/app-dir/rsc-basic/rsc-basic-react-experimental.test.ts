import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('react@experimental', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    overrideFiles: {
      'next.config.js': `
        module.exports = {
          experimental: {
            taint: true,
          }
        }
      `,
      'app/app-react-flight-channel/page.js': `
        import React from 'react'
        import ClientFlightCheck from './client-flight-check'

        export default function Page() {
          const ledger = React.createSetLedger()
          const total = React.captureLedgers(null, [ledger])
          return <ClientFlightCheck ledger={total.ledgers[0]} />
        }
      `,
      'app/app-react-flight-channel/client-flight-check.js': `
        'use client'

        import React, { useEffect, useState } from 'react'
        import { prerender } from 'react-dom/static.edge'

        function StaticProbe() {
          const [label] = useState('static-ok')
          return <span>{label}</span>
        }

        export default function ClientFlightCheck({ ledger }) {
          const [ledgerStatus, setLedgerStatus] = useState('pending')
          const [staticStatus, setStaticStatus] = useState('pending')

          useEffect(() => {
            if (ledger && typeof ledger.then === 'function') {
              ledger.then(
                (val) =>
                  setLedgerStatus(val instanceof Set ? 'set-ok' : 'unexpected'),
                () => setLedgerStatus('rejected')
              )
            } else {
              setLedgerStatus('missing')
            }

            prerender(<StaticProbe />)
              .then(async ({ prelude }) => {
                const reader = prelude.getReader()
                const decoder = new TextDecoder()
                let html = ''
                while (true) {
                  const { done, value } = await reader.read()
                  if (done) break
                  html += decoder.decode(value, { stream: true })
                }
                setStaticStatus(html.includes('static-ok') ? 'static-ok' : html)
              })
              .catch((err) => setStaticStatus('error:' + String(err)))
          }, [ledger])

          return (
            <div>
              <p id="ledger-status">{ledgerStatus}</p>
              <p id="static-status">{staticStatus}</p>
              <p id="client-react">{React.version}</p>
            </div>
          )
        }
      `,
    },
  })

  it('should opt into the react@experimental when enabling $flag', async () => {
    const resPages$ = await next.render$('/app-react')
    const [
      ssrReact,
      ssrReactDOM,
      ssrClientReact,
      ssrClientReactDOM,
      ssrClientReactDOMServer,
    ] = [
      resPages$('#react').text(),
      resPages$('#react-dom').text(),
      resPages$('#client-react').text(),
      resPages$('#client-react-dom').text(),
      resPages$('#client-react-dom-server').text(),
    ]
    expect({
      ssrReact,
      ssrReactDOM,
      ssrClientReact,
      ssrClientReactDOM,
      ssrClientReactDOMServer,
    }).toEqual({
      ssrReact: expect.stringMatching('-experimental-'),
      ssrReactDOM: expect.stringMatching('-experimental-'),
      ssrClientReact: expect.stringMatching('-experimental-'),
      ssrClientReactDOM: expect.stringMatching('-experimental-'),
      ssrClientReactDOMServer: expect.stringMatching('-experimental-'),
    })

    const browser = await next.browser('/app-react')
    const [
      browserReact,
      browserReactDOM,
      browserClientReact,
      browserClientReactDOM,
      browserClientReactDOMServer,
    ] = await browser.eval(`
      [
        document.querySelector('#react').innerText,
        document.querySelector('#react-dom').innerText,
        document.querySelector('#client-react').innerText,
        document.querySelector('#client-react-dom').innerText,
        document.querySelector('#client-react-dom-server').innerText,
      ]
    `)
    expect({
      browserReact,
      browserReactDOM,
      browserClientReact,
      browserClientReactDOM,
      browserClientReactDOMServer,
    }).toEqual({
      browserReact: expect.stringMatching('-experimental-'),
      browserReactDOM: expect.stringMatching('-experimental-'),
      // `taint` is server-only, so the browser bundle stays on standard React.
      browserClientReact: expect.stringMatching('-canary-'),
      browserClientReactDOM: expect.stringMatching('-canary-'),
      browserClientReactDOMServer: expect.stringMatching('-canary-'),
    })
  })

  it('should decode experimental Flight values and match react-dom/static on standard client React', async () => {
    const browser = await next.browser('/app-react-flight-channel')

    await retry(async () => {
      expect(await browser.elementByCss('#ledger-status').text()).toBe('set-ok')
      expect(await browser.elementByCss('#static-status').text()).toBe(
        'static-ok'
      )
    })

    expect(await browser.elementByCss('#client-react').text()).toMatch(
      '-canary-'
    )
  })
})
