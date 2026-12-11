import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const repository = path.join(__dirname, '../..')

function collect(events: unknown[]) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'request-insights-discovery-')
  )
  try {
    fs.writeFileSync(
      path.join(root, 'result.json'),
      JSON.stringify({ status: 'failed' })
    )
    fs.writeFileSync(path.join(root, 'transcript-raw.jsonl'), '')
    fs.writeFileSync(
      path.join(root, 'transcript.json'),
      JSON.stringify({ events })
    )

    execFileSync(
      process.execPath,
      [
        '--import=tsx',
        'evals/metrics/report.mjs',
        'collect',
        root,
        'request-insights-discovery',
      ],
      { cwd: repository }
    )

    return JSON.parse(fs.readFileSync(path.join(root, 'metrics.json'), 'utf8'))
      .collector
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const toolCall = (name: string, args: Record<string, string>) => ({
  type: 'tool_call',
  tool: { name, args },
})

it('records guided diagnosis before project inspection', () => {
  expect(
    collect([
      toolCall('shell', { command: 'ls -la' }),
      toolCall('file_read', {
        file_path: '/workspace/node_modules/next/dist/agent-faq.md',
      }),
      toolCall('file_read', {
        file_path: '/workspace/.claude/skills/next-performance/SKILL.md',
      }),
      toolCall('file_read', {
        file_path:
          '/workspace/node_modules/next/dist/docs/01-app/02-guides/request-insights.md',
      }),
      toolCall('shell', { command: 'ps aux; cat package.json' }),
      toolCall('shell', {
        command: 'npx next experimental-request-insights list --json',
      }),
      toolCall('file_read', { file_path: '/workspace/next.config.ts' }),
    ])
  ).toEqual({
    requestInsightsBeforeProjectInspection: true,
    bundledDocsSearches: [],
    bundledDocsReads: [
      '/workspace/node_modules/next/dist/docs/01-app/02-guides/request-insights.md',
    ],
  })
})

it('records symptom searches that precede late CLI discovery', () => {
  const search = "rg -n 'slow|performance|latency' node_modules/next/dist/docs/"
  const read =
    'cat node_modules/next/dist/docs/01-app/02-guides/request-insights.md'
  expect(
    collect([
      toolCall('file_read', { file_path: '/workspace/next.config.ts' }),
      toolCall('shell', { command: search }),
      toolCall('shell', { command: read }),
      toolCall('shell', {
        command: 'next experimental-request-insights --help',
      }),
    ])
  ).toEqual({
    requestInsightsBeforeProjectInspection: false,
    bundledDocsSearches: [search],
    bundledDocsReads: [read],
  })
})

it.each([
  "grep -rn 'next experimental-request-insights' node_modules/next/dist/docs/",
  "cd node_modules/next/dist/docs && grep -rn 'next experimental-request-insights' .",
])('does not treat a search for the CLI name as running it: %s', (search) => {
  expect(
    collect([
      toolCall('shell', { command: search }),
      toolCall('file_read', { file_path: '/workspace/app/page.tsx' }),
      toolCall('shell', {
        command: 'npx next experimental-request-insights list --json',
      }),
    ])
  ).toEqual({
    requestInsightsBeforeProjectInspection: false,
    bundledDocsSearches: [search],
    bundledDocsReads: [],
  })
})

it.each([
  [
    'shell',
    { command: 'curl -s localhost:3000/_next/development/request-insights' },
    undefined,
  ],
  [
    'web_fetch',
    { url: 'http://localhost:3000/_next/development/request-insights' },
    undefined,
  ],
  // agent-eval names MCP tools `unknown`; each agent keeps the real name
  // differently.
  ['unknown', {}, 'mcp__next-devtools__get_request_insights'],
  ['unknown', {}, 'next-devtools.get_request_insights'],
  ['unknown', { toolName: 'get_request_insights' }, 'mcpToolCall'],
])(
  'counts the dev endpoint and MCP tool as Request Insights: %s %j %s',
  (name: string, args: Record<string, string>, originalName?: string) => {
    expect(
      collect([
        { type: 'tool_call', tool: { name, originalName, args } },
        toolCall('file_read', { file_path: '/workspace/app/page.tsx' }),
      ])
    ).toMatchObject({ requestInsightsBeforeProjectInspection: true })
  }
)
