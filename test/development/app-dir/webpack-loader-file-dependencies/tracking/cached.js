const transitive = require('../tracking-value')
const candidate = require('./candidate')
const jsonCandidate = require('./json-candidate')
const mainDirectory = require('./main-dir')
const missingMainDirectory = require('./missing-main-dir')
const packageValue = require('tracking-package/value')

module.exports = `cached: ${transitive}; candidate: ${candidate}; json candidate: ${jsonCandidate}; main dir: ${mainDirectory}; missing main dir: ${missingMainDirectory}; package: ${packageValue}`
