const fs = require('fs')
const os = require('os')
const path = require('path')
const { getInstalledReactVersion } = require('../../bin/upgrade')

describe('getInstalledReactVersion', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-codemod-react-alias-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('throws a clear diagnostic when package.json aliases react to @preact/compat', () => {
    expect(() =>
      getInstalledReactVersion(tmpDir, {
        dependencies: {
          react: 'npm:@preact/compat@^17.1.1',
          'react-dom': 'npm:@preact/compat@^17.1.1',
        },
      })
    ).toThrow(
      /Detected npm alias "npm:@preact\/compat@\^17\.1\.1" for "react"[\s\S]*Next\.js requires React 19/
    )
  })

  it('throws a clear diagnostic when node_modules/react resolves to a non-react package', () => {
    const fakeReactDir = path.join(tmpDir, 'node_modules', 'react')
    fs.mkdirSync(fakeReactDir, { recursive: true })
    fs.writeFileSync(
      path.join(fakeReactDir, 'package.json'),
      JSON.stringify({ name: '@preact/compat', version: '17.1.1' })
    )

    expect(() => getInstalledReactVersion(tmpDir, {})).toThrow(
      /Resolved "react" to "@preact\/compat@17\.1\.1"[\s\S]*Next\.js requires React 19/
    )
  })

  it('returns the installed React version for an official react package', () => {
    const reactDir = path.join(tmpDir, 'node_modules', 'react')
    fs.mkdirSync(reactDir, { recursive: true })
    fs.writeFileSync(
      path.join(reactDir, 'package.json'),
      JSON.stringify({ name: 'react', version: '19.1.0' })
    )

    expect(
      getInstalledReactVersion(tmpDir, {
        dependencies: { react: '^19.1.0' },
      })
    ).toBe('19.1.0')
  })
})
