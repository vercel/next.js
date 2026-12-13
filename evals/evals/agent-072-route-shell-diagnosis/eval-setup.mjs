import { startNextServer } from './__agent_eval__/next-test-utils.mjs'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

const server = await startNextServer({
  mode: 'dev',
  port: 3100,
  detached: true,
  logFile: '/tmp/route-shell-diagnosis.log',
})
// Verify package availability in every arm before the agent starts. Warm the
// same route in every sandbox to exclude first compilation from the diagnosis.
const output = execFileSync(
  process.execPath,
  [
    'node_modules/next/dist/bin/next',
    'check',
    '/dispatch',
    '--url',
    server.url,
    '--no-browser',
    '--json',
  ],
  { encoding: 'utf8', timeout: 120000 }
)
const report = JSON.parse(output)
const source = report.routes[0]?.source
if (
  !report.ok ||
  source?.file !== 'app/dispatch/page.tsx' ||
  !source.sites.some((site) => site.label.includes('await getBoard()')) ||
  !source.sites.some((site) => site.label.includes('<Suspense'))
) {
  throw new Error(
    'The prepared dev server must return the real route trace for /dispatch.'
  )
}
if (existsSync('AGENTS.md') || existsSync('CLAUDE.md')) {
  throw new Error(
    'Agent instructions must be installed by the selected variant.'
  )
}
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
delete manifest.scripts['eval:setup']
writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\n')
rmSync('eval-setup.mjs')
