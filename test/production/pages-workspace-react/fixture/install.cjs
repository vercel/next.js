const { execFileSync } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const appPackagePath = './apps/foo/package.json'
const root = require('./package.json')
const app = require(appPackagePath)
app.dependencies.next = root.dependencies.next
writeFileSync(appPackagePath, JSON.stringify(app, null, 2))

execFileSync(
  process.platform === 'win32' ? 'npm.cmd' : 'npm',
  ['install', '--no-audit', '--no-fund'],
  { stdio: 'inherit', shell: process.platform === 'win32' }
)
