import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

function browserLogs(output: string) {
  return output
    .split('\n')
    .filter(
      (line) =>
        line.includes('[browser]') &&
        !line.includes('Next.js hydrate callback fire') &&
        !line.includes('connected to ws at') &&
        !line.includes('received ws message') &&
        !line.includes('Download the React DevTools') &&
        !line.includes('Next.js page already hydrated')
    )
}

describe('browser-log-forwarding verbose level', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should forward all logs to terminal', async () => {
    // stdout and stderr are independent pipes. Check order within each one,
    // not the order in which their chunks reach the test process.
    let stdout = ''
    let stderr = ''
    function onStdout(chunk: string) {
      stdout += chunk
    }
    function onStderr(chunk: string) {
      stderr += chunk
    }
    next.on('stdout', onStdout)
    next.on('stderr', onStderr)
    try {
      await next.browser('/')
      await retry(() => {
        expect(stdout).toContain('[browser] browser log:')
        expect(stdout).toContain('[browser] browser info:')
        expect(stdout).toContain('[browser] browser debug:')
        expect(stderr).toContain('[browser] browser warn:')
        expect(stderr).toContain('[browser] browser error:')
      })
    } finally {
      next.off('stdout', onStdout)
      next.off('stderr', onStderr)
    }

    expect(browserLogs(stdout)).toMatchInlineSnapshot(`
      [
        "[browser] browser log: this is a log message (app/page.tsx:7:13)",
        "[browser] browser info: this is an info message (app/page.tsx:8:13)",
        "[browser] browser debug: this is a debug message (app/page.tsx:11:13)",
      ]
    `)
    expect(browserLogs(stderr)).toMatchInlineSnapshot(`
      [
        "[browser] browser warn: this is a warning message (app/page.tsx:9:13)",
        "[browser] browser error: this is an error message ",
      ]
    `)
  })
})
