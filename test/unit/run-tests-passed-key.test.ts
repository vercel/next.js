import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { passedTestKey, TestProfile } from '../lib/test-result-cache'

describe('passedTestKey and TestProfile passed-test cache', () => {
  const testFile = 'test/production/pages-dir/production/test/index.test.ts'
  const originalEnv = { ...process.env }

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key]
      }
    }
    Object.assign(process.env, originalEnv)
  })

  it('keys passed tests by mode, browser, and device while aliasing unset browser to chrome', () => {
    const defaultBrowser = passedTestKey(testFile, { NEXT_TEST_MODE: 'start' })
    const chrome = passedTestKey(testFile, {
      NEXT_TEST_MODE: 'start',
      BROWSER_NAME: 'chrome',
    })
    const firefox = passedTestKey(testFile, {
      NEXT_TEST_MODE: 'start',
      BROWSER_NAME: 'firefox',
    })
    const safari = passedTestKey(testFile, {
      NEXT_TEST_MODE: 'start',
      BROWSER_NAME: 'safari',
    })
    const safariMobile = passedTestKey(testFile, {
      NEXT_TEST_MODE: 'start',
      BROWSER_NAME: 'safari',
      DEVICE_NAME: 'iPhone XR',
    })
    const firefoxDev = passedTestKey(testFile, {
      NEXT_TEST_MODE: 'dev',
      BROWSER_NAME: 'firefox',
    })

    expect(defaultBrowser).toBe(chrome)
    expect(firefox).not.toBe(safari)
    expect(safari).not.toBe(safariMobile)
    expect(firefox).not.toBe(firefoxDev)
  })

  it('does not skip Safari or emulated-device runs using results recorded by another browser', () => {
    const dir = mkdtempSync(join(tmpdir(), 'next-passed-tests-'))
    const passedFile = join(dir, 'passed.txt')
    try {
      process.env.CI = 'true'
      process.env.GITHUB_SHA = '0123456789abcdef'
      process.env.NEXT_TEST_PASSED_FILE = passedFile
      delete process.env.NEXT_FLAKE_DETECTION
      delete process.env.NEXT_TEST_SKIP_RESULT_CACHE

      // Record a passing run under Firefox in start mode.
      process.env.NEXT_TEST_MODE = 'start'
      process.env.BROWSER_NAME = 'firefox'
      delete process.env.DEVICE_NAME
      const firefoxEntry = passedTestKey(testFile)
      writeFileSync(passedFile, `${firefoxEntry}\0`)

      const firefoxPassed = new TestProfile().loadPassedTests()
      expect(firefoxPassed.has(passedTestKey(testFile))).toBe(true)

      // Safari sharing the same passed-tests file must not treat Firefox's pass as cached.
      process.env.BROWSER_NAME = 'safari'
      const safariPassed = new TestProfile().loadPassedTests()
      expect(safariPassed.has(passedTestKey(testFile))).toBe(false)

      // Recording desktop Safari must still not skip an emulated device run.
      writeFileSync(passedFile, `${firefoxEntry}\0${passedTestKey(testFile)}\0`)
      expect(
        new TestProfile().loadPassedTests().has(passedTestKey(testFile))
      ).toBe(true)

      process.env.DEVICE_NAME = 'iPhone XR'
      expect(
        new TestProfile().loadPassedTests().has(passedTestKey(testFile))
      ).toBe(false)

      // Different test mode must not match either.
      process.env.BROWSER_NAME = 'firefox'
      delete process.env.DEVICE_NAME
      process.env.NEXT_TEST_MODE = 'dev'
      expect(
        new TestProfile().loadPassedTests().has(passedTestKey(testFile))
      ).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('treats NEXT_TEST_SKIP_SHARED_BROWSER as an operational ignored variable', () => {
    process.env.NEXT_TEST_SKIP_SHARED_BROWSER = '1'
    const profile = new TestProfile()
    expect(profile.ignoredVars).toContain('NEXT_TEST_SKIP_SHARED_BROWSER')
    expect(
      profile.entries.some(([key]) => key === 'NEXT_TEST_SKIP_SHARED_BROWSER')
    ).toBe(false)
  })
})
