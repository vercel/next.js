import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assetFromVar,
  bareSubdir,
  directDot,
  directDotSlash,
  directParent,
  directParentSlash,
  directSubdir,
  directSubdirDot,
  directSubdirParent,
  directoryAlternatives,
  directoryTernary,
  dotFromVar,
  dotQuery,
  dotSlashHash,
  doubleDotFile,
  externalDirUrl,
  hiddenFile,
  mixedAlternative,
  mixedTernary,
  nestedDirectoryTernary,
  rootDir,
} from './with-index/emscripten.mjs'
import {
  bareDot,
  dynamicSubdir,
  scriptDirectory,
} from './without-index/emscripten.mjs'

it('does not resolve new URL(".", _scriptName) to sibling index.js', () => {
  expect(dotFromVar).toBeInstanceOf(URL)
  expect(dotFromVar.protocol).toBe('file:')
  expect(dotFromVar.pathname).toMatch(/\/url-directory\/input\/with-index\/$/)
  expect(dotFromVar.href).not.toContain('index.')
  expect(new URL('foo.wasm', dotFromVar).pathname).toMatch(
    /\/url-directory\/input\/with-index\/foo\.wasm$/
  )
})

it('resolves direct directory URL specifiers at runtime without bundling', () => {
  expect(directDot.pathname).toMatch(/\/url-directory\/input\/with-index\/$/)
  expect(directDotSlash.pathname).toMatch(
    /\/url-directory\/input\/with-index\/$/
  )
  expect(directParent.pathname).toMatch(/\/url-directory\/input\/$/)
  expect(directParentSlash.pathname).toMatch(/\/url-directory\/input\/$/)
  expect(directSubdir.pathname).toMatch(
    /\/url-directory\/input\/with-index\/sub\/$/
  )
  expect(directSubdirDot.pathname).toMatch(
    /\/url-directory\/input\/with-index\/sub\/$/
  )
  expect(directSubdirParent.pathname).toMatch(
    /\/url-directory\/input\/with-index\/$/
  )
  expect(bareSubdir.pathname).toMatch(
    /\/url-directory\/input\/with-index\/sub\/$/
  )
  expect(rootDir.pathname).toBe(new URL('/', directDot.href).pathname)
  expect(rootDir.pathname).toMatch(/^\/(?:[A-Za-z]:\/)?$/)

  expect(dotQuery.pathname).toMatch(/\/url-directory\/input\/with-index\/$/)
  expect(dotQuery.search).toBe('?foo=1')

  expect(dotSlashHash.pathname).toMatch(/\/url-directory\/input\/with-index\/$/)
  expect(dotSlashHash.hash).toBe('#bar')

  expect(externalDirUrl.href).toBe('https://example.com/dir/')
})

it('handles directory URLs without a sibling index.js with no warnings or errors', () => {
  expect(scriptDirectory).toMatch(
    /^file:\/\/\/.*\/url-directory\/input\/without-index\/$/
  )
  expect(bareDot).toBeInstanceOf(URL)
  expect(bareDot.pathname).toMatch(/\/url-directory\/input\/without-index\/$/)
  expect(dynamicSubdir('nested').pathname).toMatch(
    /\/url-directory\/input\/without-index\/nested\/$/
  )
})

it('handles directory alternatives and ternaries cleanly', () => {
  expect(directoryAlternatives(false).pathname).toMatch(
    /\/url-directory\/input\/with-index\/$/
  )
  expect(directoryAlternatives(true).pathname).toMatch(
    /\/url-directory\/input\/with-index\/sub\/$/
  )

  expect(directoryTernary(true).pathname).toMatch(
    /\/url-directory\/input\/with-index\/$/
  )
  expect(directoryTernary(false).pathname).toMatch(
    /\/url-directory\/input\/with-index\/sub\/$/
  )

  expect(nestedDirectoryTernary(true, false).pathname).toMatch(
    /\/url-directory\/input\/with-index\/$/
  )
  expect(nestedDirectoryTernary(false, false).pathname).toMatch(
    /\/url-directory\/input\/with-index\/sub\/$/
  )
  expect(nestedDirectoryTernary(true, true).pathname).toMatch(
    /\/url-directory\/input\/$/
  )

  expect(mixedAlternative(false).pathname).toMatch(
    /\/url-directory\/input\/with-index\/$/
  )
  expect(mixedAlternative(true).pathname).toMatch(
    /\/url-directory\/input\/with-index\/asset\.txt$/
  )

  expect(mixedTernary(true).pathname).toMatch(
    /\/url-directory\/input\/with-index\/$/
  )
  expect(mixedTernary(false).pathname).toMatch(
    /\/url-directory\/input\/with-index\/asset\.txt$/
  )
})

it('still bundles regular file, dotfile, and double-dot file URLs', () => {
  expect(assetFromVar).toBeInstanceOf(URL)
  expect(assetFromVar.pathname).toMatch(/\/asset\.[\w-]+\.txt$/)
  expect(assetFromVar.toString()).not.toContain('/input/with-index/asset.txt')

  expect(hiddenFile).toBeInstanceOf(URL)
  expect(hiddenFile.pathname).toMatch(/\/\.hidden\.[\w-]+$/)
  expect(hiddenFile.toString()).not.toContain('/input/with-index/.hidden')

  expect(doubleDotFile).toBeInstanceOf(URL)
  expect(doubleDotFile.pathname).toMatch(/\/foo\.\.[\w-]+\.bar$/)
  expect(doubleDotFile.toString()).not.toContain('/input/with-index/foo..bar')

  const staticDir = path.resolve(
    fileURLToPath(dotFromVar.href),
    '../../output/static'
  )
  const staticFiles = fs.readdirSync(staticDir)
  expect(staticFiles.some((f) => f.startsWith('index.'))).toBe(false)
  expect(staticFiles.some((f) => f.startsWith('asset.'))).toBe(true)
})
