import { spawn, execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
import { startNextServer } from './__agent_eval__/next-test-utils.mjs'

const service = spawn(
  process.execPath,
  [
    '-e',
    `require('node:http').createServer((request, response) => {
      if (request.url !== '/reports') {
        response.statusCode = 404
        return response.end()
      }
      response.setHeader('content-type', 'application/json')
      setTimeout(() => response.end(JSON.stringify({
        title: 'Quarterly report',
        summary: 'Revenue and retention remain on plan.',
        updatedAt: '2026-11-30',
      })), 1500)
    }).listen(4319, '127.0.0.1')`,
  ],
  { detached: true, stdio: 'ignore' }
)
service.unref()

for (let attempt = 0; attempt < 100; attempt++) {
  try {
    const response = await fetch('http://127.0.0.1:4319/reports')
    if (response.ok) break
  } catch {}
  if (attempt === 99) throw new Error('report service did not start')
  await setTimeout(100)
}

execFileSync('npm', ['install', '--global', 'agent-browser@0.31.1'], {
  stdio: 'inherit',
})
execFileSync('agent-browser', ['install'], { stdio: 'inherit' })

await startNextServer({
  mode: 'dev',
  port: 3100,
  detached: true,
  logFile: '/tmp/agent-064-next-dev.log',
})

const packageJson = JSON.parse(readFileSync('package.json', 'utf8'))
delete packageJson.scripts['eval:setup']
writeFileSync('package.json', `${JSON.stringify(packageJson, null, 2)}\n`)
rmSync(new URL(import.meta.url))
