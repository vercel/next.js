const nextJest = require('next/jest')

const createJestConfig = nextJest({
  dir: './',
})

module.exports = createJestConfig({
  testEnvironment: 'jest-environment-jsdom',
  resolver: '<rootDir>/custom-resolver.js',
  moduleNameMapper: {
    '^@/special/(.*)$': '<rootDir>/custom/$1',
  },
})
