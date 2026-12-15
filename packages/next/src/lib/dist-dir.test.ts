import { resolve } from 'path'
import {
  InvalidDistDirError,
  ReservedDistDirError,
  verifyDistDir,
} from './dist-dir'

describe('verifyDistDir', () => {
  // An app at <repo>/apps/web, inside a monorepo rooted at <repo>.
  const appDir = '/repo/apps/web'
  const workspaceRoot = '/repo'
  const verify = (distDir: string) =>
    verifyDistDir(resolve(appDir, distDir), appDir, workspaceRoot)

  it.each([
    '.next', // inside the app
    '.next/dev',
    '..next', // name starts with two dots, but is still inside the app
    '.cache',
    '../.next', // beside the app, still in the workspace
    '../../.next', // at the workspace root, as Nx monorepos use
    '../../..cache', // name starts with two dots, but is inside the workspace
    'out', // a conventional export directory, not served by the server
    'publicity', // shares a prefix with public, but is a different directory
    '../public', // a sibling of the app, so not the app's served public dir
  ])('allows %s', (distDir) => {
    expect(() => verify(distDir)).not.toThrow()
  })

  it.each([
    '.', // the app itself
    '..', // an intermediate directory containing the app
    '../..', // the workspace root, also containing the app
    '../../..', // above the workspace
    '/tmp/elsewhere',
  ])('rejects %s', (distDir) => {
    expect(() => verify(distDir)).toThrow(InvalidDistDirError)
  })

  it.each([
    'public', // the served public directory
    './public', // the same directory, spelled relatively
    'public/../public', // the same directory, reached through an alias
    'public/build', // nested inside the served public directory
    'static', // the served legacy static directory
    'static/build', // nested inside the served legacy static directory
  ])('rejects the served static root %s', (distDir) => {
    expect(() => verify(distDir)).toThrow(ReservedDistDirError)
  })

  it.each(['.next', '..next'])(
    'allows an in-app %s distDir when the inferred workspace root is unrelated',
    (distDir) => {
      expect(() =>
        verifyDistDir(`${appDir}/${distDir}`, appDir, '/custom/root')
      ).not.toThrow()
    }
  )
})
