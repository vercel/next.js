#!/usr/bin/env node
const { openProject } = require('./index')

const [command, ...args] = process.argv.slice(2)
if (command !== 'audit' || args.some((arg) => arg !== '--json')) {
  console.error('Usage: next-route-graph audit [--json]')
  process.exitCode = command === '--help' ? 0 : 2
} else {
  try {
    const graph = openProject(process.cwd())
    if (!graph)
      throw new Error(
        'Install @vercel/turbograph 0.10.0 with its native package in this project.'
      )
    process.exitCode = graph.audit(args)
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
  }
}
