import { join } from 'path'
import { ReservedDistDirError, verifyDistDir } from './dist-dir'

describe('verifyDistDir', () => {
  const appDir = '/repo/apps/web'
  // The build output directory is the configured value joined onto the
  // application directory.
  const verify = (distDir: string) =>
    verifyDistDir(join(appDir, distDir), appDir)

  it.each([
    '.next', // the default
    'build', // a custom directory inside the app
    'out', // a conventional export directory, not served by the server
    'publicity', // shares a prefix with public, but is a different directory
    'statics', // shares a prefix with static, but is a different directory
    '.next/static', // a static directory that is not the app's own
    '../public', // a sibling of the app, so not the app's served public dir
    '../build', // outside the app, which this check does not restrict
  ])('allows %s', (distDir) => {
    expect(() => verify(distDir)).not.toThrow()
  })

  it.each([
    'public', // the served public directory
    './public', // the same directory, spelled relatively
    'public/', // the same directory, with a trailing separator
    '/public', // a leading separator still joins onto the app directory
    'public/../public', // the same directory, reached through an alias
    'public/build', // nested inside the served public directory
    'static', // the served legacy static directory
    './static', // the same directory, spelled relatively
    'static/build', // nested inside the served legacy static directory
  ])('rejects the served static root %s', (distDir) => {
    expect(() => verify(distDir)).toThrow(ReservedDistDirError)
  })

  it('names the reserved directory and links to its error page', () => {
    expect(() => verify('public/build')).toThrow(
      "The 'public' directory is reserved in Next.js and can not be set as the 'distDir' or contain it."
    )
    expect(() => verify('public/build')).toThrow(
      'https://nextjs.org/docs/messages/can-not-output-to-public'
    )
    expect(() => verify('static')).toThrow(
      'https://nextjs.org/docs/messages/can-not-output-to-static'
    )
  })
})
