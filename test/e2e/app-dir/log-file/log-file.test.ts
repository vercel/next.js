import { execFile } from 'child_process'
import fs from 'fs'
import path from 'path'
import { promisify } from 'util'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

async function browserWarnings(...args: string[]) {
  const nextBin = path.join(
    path.dirname(require.resolve('next/package')),
    'dist/bin/next'
  )
  const { stdout } = await promisify(execFile)(process.execPath, [
    nextBin,
    'internal',
    'browser-warnings',
    ...args,
  ])
  return JSON.parse(stdout)
}

describe('log-file', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  function getLogFilePath(): string {
    const logFilePath = path.join(
      next.testDir,
      next.distDir,
      'logs',
      'next-development.log'
    )
    return logFilePath
  }

  function hasLogFile(): boolean {
    const logPath = getLogFilePath()

    return fs.existsSync(logPath)
  }

  function readLogFile(): string {
    const logPath = getLogFilePath()
    if (fs.existsSync(logPath)) {
      return fs.readFileSync(logPath, 'utf8')
    }
    return ''
  }

  let previousLogContent = ''

  function normalizeLogContent(content: string): string {
    return (
      content
        // Strip lines containing "Download the React DevTools"
        .split('\n')
        .filter((line) => {
          if (!line.trim()) return false
          // Parse JSON and filter out the noise logs
          try {
            const log = JSON.parse(line)
            // FIXME: Remove the DEP0144 allowance once require-cache stops using module.parent.
            if (
              log.source === 'Server' &&
              log.level === 'ERROR' &&
              /^\(node:\d+\) \[DEP0144\] DeprecationWarning: module\.parent/.test(
                log.message
              )
            ) {
              return false
            }
            if (
              /Download the React DevTools|connected to ws at|received ws message|Next.js page already hydrated|Next.js hydrate callback fired|Compiling|Compiled|Ready in/.test(
                log.message
              )
            ) {
              return false
            }
            return true
          } catch {
            return false
          }
        })
        .map((line) => {
          // Normalize timestamps in JSON to consistent format
          try {
            const log = JSON.parse(line)
            log.timestamp = 'xx:xx:xx.xxx'
            return JSON.stringify(log)
          } catch {
            return line
          }
        })
        .join('\n')
    )
  }

  function getNewLogContent(): string {
    const currentContent = readLogFile()
    const newContent = currentContent.slice(previousLogContent.length)
    return normalizeLogContent(newContent)
  }

  beforeEach(async () => {
    await next.fetch('/404')
    // Reset log tracking at the start of each test to only capture new logs
    previousLogContent = readLogFile()
  })

  it('should capture RSC logging in log file', async () => {
    // Request to RSC page and wait for hydration
    await next.browser('/server')
    // Wait for logs to be written (increased timeout for batched logging)
    await new Promise((resolve) => setTimeout(resolve, 2000))

    if (isNextDev) {
      await retry(async () => {
        if (process.env.IS_WEBPACK_TEST) {
          expect(readLogFile()).toContain(
            '[DEP0144] DeprecationWarning: module.parent'
          )
        }
        const newLogContent = getNewLogContent()
        // The server logs will be replayed in the browser, but they'll not be forwarded to terminal,
        // as terminal already has them in the first place.
        expect(newLogContent).toMatchInlineSnapshot(`
         "{"timestamp":"xx:xx:xx.xxx","source":"Server","level":"LOG","message":"RSC: This is a log message from server component"}
         {"timestamp":"xx:xx:xx.xxx","source":"Server","level":"ERROR","message":"RSC: This is an error message from server component"}
         {"timestamp":"xx:xx:xx.xxx","source":"Server","level":"WARN","message":"RSC: This is a warning message from server component"}"
        `)
      })
    } else {
      expect(hasLogFile()).toBe(false)
    }
  })

  it('should capture client logging in log file', async () => {
    // Make request to client page and wait for hydration
    const browser = await next.browser('/client')
    // Wait for console.log to be logged in browser
    await retry(async () => {
      const logs = await browser.log()
      expect(logs).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining('Client: Complex circular object'),
          source: 'log',
        })
      )
      expect(logs).toContainEqual(
        expect.objectContaining({
          message: 'Client: This is an error message from client component',
          source: 'error',
        })
      )
    })
    // Wait for logs to be written (reduced timeout with faster flush)
    await new Promise((resolve) => setTimeout(resolve, 2000))

    if (isNextDev) {
      await retry(async () => {
        const newLogContent = getNewLogContent()
        // Only browser only logs are being forwarded to terminal
        expect(newLogContent).toMatchInlineSnapshot(`
         "{"timestamp":"xx:xx:xx.xxx","source":"Browser","level":"LOG","message":"Client: Complex circular object: {\\"data\\":{\\"nested\\":{\\"items\\":[1,2,3],\\"value\\":42},\\"parent\\":\\"[Circular]\\"},\\"metadata\\":{\\"name\\":\\"safe stringify\\",\\"version\\":\\"1.0.0\\"},\\"name\\":\\"test\\"}"}
         {"timestamp":"xx:xx:xx.xxx","source":"Browser","level":"ERROR","message":"Client: This is an error message from client component \\n    at ClientPage.useInsertionEffect (app/client/page.tsx:25:13)\\n  23 |     circularObj.data.parent = circularObj\\n  24 |     console.log('Client: Complex circular object:', circularObj)\\n> 25 |     console.error('Client: This is an error message from client component')\\n     |             ^\\n  26 |     console.warn('Client: This is a warning message from client component')\\n  27 |   }, [])\\n  28 | (app/client/page.tsx:25:13)"}
         {"timestamp":"xx:xx:xx.xxx","source":"Server","level":"ERROR","message":"[browser] \\"Client: This is an error message from client component\\" \\"\\\\n    at ClientPage.useInsertionEffect (app/client/page.tsx:25:13)\\\\n  23 |     circularObj.data.parent = circularObj\\\\n  24 |     console.log('Client: Complex circular object:', circularObj)\\\\n> 25 |     console.error('Client: This is an error message from client component')\\\\n     |             ^\\\\n  26 |     console.warn('Client: This is a warning message from client component')\\\\n  27 |   }, [])\\\\n  28 |\\" \\"(app/client/page.tsx:25:13)\\""}
         {"timestamp":"xx:xx:xx.xxx","source":"Browser","level":"WARN","message":"Client: This is a warning message from client component"}
         {"timestamp":"xx:xx:xx.xxx","source":"Server","level":"WARN","message":"[browser] \\"Client: This is a warning message from client component\\" \\"(app/client/page.tsx:26:13)\\""}"
        `)
      })
    } else {
      expect(hasLogFile()).toBe(false)
    }
  })

  if (isNextDev) {
    it('reports browser warnings and failed assertions while logging continues', async () => {
      const browser = await next.browser('/client')
      try {
        await browser.eval(() => {
          console.warn('warning during continuous output')
          console.assert(true, 'passing browser assertion')
          console.assert(false, 'failing browser assertion')
          window.setInterval(() => console.info('continuous output'), 20)
        })
        await retry(() => {
          const log = getNewLogContent()
          expect(log).toContain('failing browser assertion')
          expect(log).toContain('continuous output')
        })
        const { warnings } = await browserWarnings(next.testDir)
        expect(warnings).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              level: 'WARN',
              message: 'warning during continuous output',
            }),
            expect.objectContaining({
              level: 'ASSERT',
              message: expect.stringContaining('failing browser assertion'),
            }),
          ])
        )
        expect(warnings).not.toContainEqual(
          expect.objectContaining({
            message: expect.stringContaining('passing browser assertion'),
          })
        )
      } finally {
        await browser.close()
      }
    })

    it('keeps complete records at the start of the bounded log tail', async () => {
      const file = path.join(path.dirname(getLogFilePath()), 'tail-test.log')
      const warn =
        JSON.stringify({
          source: 'Browser',
          level: 'WARN',
          message: 'first in tail',
        }) + '\n'
      // The warning and a single incomplete record fill the 256 KiB window.
      const tail =
        warn + '{"message":"'.padEnd(256 * 1024 - Buffer.byteLength(warn), 'x')
      fs.writeFileSync(file, '{}\n' + tail)
      try {
        expect(await browserWarnings('--log-file', file)).toEqual({
          truncated: true,
          browserEntries: 1,
          unreadableLines: 0,
          warnings: [{ level: 'WARN', message: 'first in tail', count: 1 }],
        })
        // Move the start one byte into the warning, so neither record is complete.
        fs.appendFileSync(file, 'x')
        expect(await browserWarnings('--log-file', file)).toEqual({
          truncated: true,
          browserEntries: 0,
          unreadableLines: 0,
          warnings: [],
        })
      } finally {
        fs.unlinkSync(file)
      }
      await expect(browserWarnings('--log-file', file)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(`No development log found at ${file}`),
      })
    })
  }

  // The snapshot includes an `ArrayBuffer.prototype.detached` warning that
  // only React 19+ emits during Pages Router SSR.
  // @force-gate !react18
  it('should capture logging in pages router', async () => {
    // Make request to page with getServerSideProps
    await next.browser('/pages-router-page')
    // Wait for logs to be written (increased timeout for batched logging)
    await new Promise((resolve) => setTimeout(resolve, 2000))

    if (isNextDev) {
      await retry(async () => {
        const newLogContent = getNewLogContent()
        expect(newLogContent).toMatchInlineSnapshot(`
         "{"timestamp":"xx:xx:xx.xxx","source":"Server","level":"LOG","message":"Pages Router SSR: This is a log message from getServerSideProps"}
         {"timestamp":"xx:xx:xx.xxx","source":"Server","level":"ERROR","message":"Pages Router SSR: This is an error message from getServerSideProps"}
         {"timestamp":"xx:xx:xx.xxx","source":"Server","level":"WARN","message":"Pages Router SSR: This is a warning message from getServerSideProps"}
         {"timestamp":"xx:xx:xx.xxx","source":"Server","level":"LOG","message":"Pages Router isomorphic: This is a log message from render"}
         {"timestamp":"xx:xx:xx.xxx","source":"Server","level":"ERROR","message":"React encountered an empty buffer when writing in an environment that does not support ArrayBuffer.prototype.detached. This could be a security issue if the buffer was not actually empty. Please use a modern Edge runtime that supports ArrayBuffer.prototype.detached."}
         {"timestamp":"xx:xx:xx.xxx","source":"Browser","level":"LOG","message":"Pages Router isomorphic: This is a log message from render"}"
        `)
      })
    } else {
      expect(hasLogFile()).toBe(false)
    }
  })
})
