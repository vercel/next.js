import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'node:path'

export const strictRouteTypes =
  process.env.__NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES === 'true'

export function setupTsconfigVerifier(typescriptVersion?: string) {
  const { next } = nextTestSetup({
    files: {
      app: new FileRef(join(__dirname, 'app')),
      pages: new FileRef(join(__dirname, 'pages')),
      'value.ts': new FileRef(join(__dirname, 'value.ts')),
    },
    nextConfig: {
      experimental: { useTypeScriptCli: false },
    },
    env: {
      NEXT_PRIVATE_LOCAL_DEV: '',
    },
    skipStart: true,
    ...(typescriptVersion
      ? { dependencies: { typescript: typescriptVersion } }
      : {}),
  })

  async function resetTsconfig() {
    await next.deleteFile('tsconfig.json')
    await next.deleteFile('tsconfig.base.json')
  }

  beforeEach(resetTsconfig)
  afterEach(resetTsconfig)
  return next
}
