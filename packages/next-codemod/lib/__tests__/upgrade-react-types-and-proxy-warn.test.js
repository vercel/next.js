const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  buildReactTypesCodemodCommand,
  hasTypeScriptProject,
} = require('../../bin/upgrade')
const middlewareToProxy = require('../../transforms/middleware-to-proxy').default

describe('@next/codemod React types JS filter and proxy import warnings', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-codemod-9d-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('skips types-react-codemod for pure JS projects and enables it for TS projects', () => {
    expect(hasTypeScriptProject(tmpDir, { dependencies: { next: '16.0.0' } })).toBe(
      false
    )
    expect(
      hasTypeScriptProject(tmpDir, {
        devDependencies: { typescript: '^5.8.0' },
      })
    ).toBe(true)

    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), '{}')
    expect(hasTypeScriptProject(tmpDir, {})).toBe(true)
  })

  it('excludes .js/.jsx/.mjs/.cjs files in the types-react-codemod command', () => {
    const cmd = buildReactTypesCodemodCommand('npx --yes')
    expect(cmd).toContain(
      '--ignore-pattern "**/{node_modules/**,*.js,*.jsx,*.mjs,*.cjs}"'
    )
    expect(cmd).toContain('types-react-codemod@latest --yes')
  })

  it('warns when middleware-to-proxy renames a file importing next/router or client React APIs', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      middlewareToProxy({
        path: path.join(tmpDir, 'src', 'middleware.ts'),
        source: `
import { createContext } from 'react'
import Router from 'next/router'
import { NextResponse } from 'next/server'

export function middleware() {
  void createContext
  void Router
  return NextResponse.next()
}
`,
      })

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('react (createContext), next/router')
      )
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('react-server')
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('does not warn for type-only react imports in middleware-to-proxy', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      middlewareToProxy({
        path: path.join(tmpDir, 'src', 'middleware.ts'),
        source: `
import type { Context } from 'react'
import { NextResponse } from 'next/server'

export function middleware() {
  return NextResponse.next()
}
`,
      })

      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})
