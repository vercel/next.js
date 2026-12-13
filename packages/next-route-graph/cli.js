#!/usr/bin/env node
const { main } = require('./dist/commands')
main(process.cwd(), process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error(error.message)
    process.exitCode = 2
  })
