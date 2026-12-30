import { nextTestSetup } from 'e2e-utils'
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants'
import { createDefineEnv, loadBindings } from 'next/dist/build/swc'
import type {
  Issue,
  MemoryEvictionMode,
  StyledString,
} from 'next/dist/build/swc/types'
import loadConfig from 'next/dist/server/config'
import path from 'path'

function normalizePath(path: string) {
  return path
    .replace(/\[project\].+\/node_modules\//g, '[project]/.../node_modules/')
    .replace(
      /\[project\]\/packages\/next\//g,
      '[project]/.../node_modules/next/'
    )
}

function styledStringToMarkdown(styled: StyledString): string {
  switch (styled.type) {
    case 'text':
      return styled.value
    case 'strong':
      return '**' + styled.value + '**'
    case 'code':
      return '`' + styled.value + '`'
    case 'line':
      return styled.value.map(styledStringToMarkdown).join('')
    case 'stack':
      return styled.value.map(styledStringToMarkdown).join('\n')
    default:
      throw new Error('Unknown StyledString type', styled)
  }
}

export function normalizeIssues(issues: Issue[]) {
  return issues
    .map((issue) => ({
      ...issue,
      detail:
        issue.detail && normalizePath(styledStringToMarkdown(issue.detail)),
      filePath: issue.filePath && normalizePath(issue.filePath),
      source: issue.source && {
        ...issue.source,
        source: normalizePath(issue.source.source.ident),
      },
    }))
    .sort((a, b) => {
      const a_ = JSON.stringify(a)
      const b_ = JSON.stringify(b)
      if (a_ < b_) return -1
      if (a_ > b_) return 1
      return 0
    })
}

export function pagesIndexCode(text, props = {}) {
  return `import props from "../lib/props.js";
export default () => <div>${text}</div>;
export function getServerSideProps() { return { props: { ...props, ...${JSON.stringify(
    props
  )}} } }`
}

export function appPageCode(text) {
  return `import Client from "./client.tsx";
export default () => <div>${text}<Client /></div>;`
}

export function setupNextRsApiTest() {
  const { next } = nextTestSetup({
    skipStart: true,
    files: {
      'pages/index.js': pagesIndexCode('hello world'),
      'lib/props.js': 'export default {}',
      'pages/page-nodejs.js': 'export default () => <div>hello world</div>',
      'pages/page-edge.js':
        'export default () => <div>hello world</div>\nexport const config = { runtime: "experimental-edge" }',
      'pages/api/nodejs.js':
        'export default () => Response.json({ hello: "world" })',
      'pages/api/edge.js':
        'export default () => Response.json({ hello: "world" })\nexport const config = { runtime: "edge" }',
      'app/layout.tsx':
        'export default function RootLayout({ children }: { children: any }) { return (<html><body>{children}</body></html>)}',
      'app/loading.tsx':
        'export default function Loading() { return <>Loading</> }',
      'app/app/page.tsx': appPageCode('hello world'),
      'app/app/client.tsx':
        '"use client";\nexport default () => <div>hello world</div>',
      'app/app-edge/page.tsx':
        'export default () => <div>hello world</div>\nexport const runtime = "edge"',
      'app/app-nodejs/page.tsx': 'export default () => <div>hello world</div>',
      'app/route-nodejs/route.ts':
        'export function GET() { return Response.json({ hello: "world" }) }',
      'app/route-edge/route.ts':
        'export function GET() { return Response.json({ hello: "world" }) }\nexport const runtime = "edge"',
    },
  })
  return next
}

export async function createNextRsApiProject(testDir: string) {
  const nextConfig = await loadConfig(PHASE_DEVELOPMENT_SERVER, testDir)
  const bindings = await loadBindings()
  const rootPath = process.env.NEXT_SKIP_ISOLATE
    ? path.resolve(__dirname, '../../..')
    : testDir
  const distDir = '.next'
  const projectResult = await bindings.turbo.createProject(
    {
      env: {},
      nextConfig: nextConfig,
      rootPath,
      projectPath: path.relative(rootPath, testDir) || '.',
      distDir,
      watch: {
        enable: true,
      },
      dev: true,
      defineEnv: createDefineEnv({
        projectPath: testDir,
        isTurbopack: true,
        clientRouterFilters: undefined,
        config: nextConfig,
        dev: true,
        distDir: path.join(rootPath, distDir),
        fetchCacheKeyPrefix: undefined,
        hasRewrites: false,
        middlewareMatchers: undefined,
        rewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [],
        },
      }),
      buildId: 'development',
      encryptionKey: '12345',
      previewProps: {
        previewModeId: 'development',
        previewModeEncryptionKey: '12345',
        previewModeSigningKey: '12345',
      },
      browserslistQuery: 'last 2 versions',
      noMangling: false,
      writeRoutesHashesManifest: false,
      currentNodeJsVersion: '18.0.0',
      isPersistentCachingEnabled: false,
      nextVersion: '0.0.0',
    },
    {
      turbopackMemoryEviction: 'off' as MemoryEvictionMode,
    }
  )
  const initializationIssues = normalizeIssues(projectResult.issues)
  if (initializationIssues.length > 0) {
    // Stop native observation, which would otherwise outlive the failed setup.
    await projectResult.value.shutdown()
    throw new Error(
      `Project initialization failed:\n${JSON.stringify(initializationIssues, null, 2)}`
    )
  }
  return projectResult.value
}
