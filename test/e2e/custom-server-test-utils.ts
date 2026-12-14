import { isNextDev } from 'e2e-utils'

export const sharedDeps = { 'get-port': '5.1.1' }
export const sharedNodeEnv = isNextDev ? 'development' : 'production'
export const deprecatedWarning = (method: string) =>
  `The \`app.${method}()\` method is deprecated in custom servers.`

export function describeCustomServer(
  register: (protocol: {
    useHttps: string
    tlsOpts: { rejectUnauthorized: boolean } | undefined
  }) => void
) {
  describe.each([
    { title: 'HTTP', useHttps: 'false' },
    { title: 'HTTPS', useHttps: 'true' },
  ])('Custom Server $title', ({ useHttps }) => {
    // The HTTPS server presents a self-signed certificate that the test process
    // does not trust. Setting `process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'`
    // does not take effect from inside the Jest VM context, so skip cert
    // verification per request instead.
    const tlsOpts =
      useHttps === 'true' ? { rejectUnauthorized: false } : undefined

    register({ useHttps, tlsOpts })
  })
}
