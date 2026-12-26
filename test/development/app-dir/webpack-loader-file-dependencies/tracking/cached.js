const transitive = require('../tracking-value')
const candidate = require('./candidate')
const jsonCandidate = require('./json-candidate')
const packageValue = require('tracking-package/value')

module.exports = `cached: ${transitive}; candidate: ${candidate}; json candidate: ${jsonCandidate}; package: ${packageValue}`
