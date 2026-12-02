const nextJest = require('next/jest')

const createJestConfig = nextJest({
  dir: './',
})

module.exports = createJestConfig({
  testEnvironment: 'node',
  moduleDirectories: ['node_modules', '<rootDir>/'],
})
