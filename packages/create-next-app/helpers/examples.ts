/* oxlint-disable import-js/no-extraneous-dependencies */
import { Readable } from 'node:stream'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, sep, posix } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { x } from 'tar'

export type RepoInfo = {
  username: string
  name: string
  branch: string
  filePath: string
}

export async function isUrlOk(url: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'HEAD',
        signal: AbortSignal.timeout(15_000),
      })
      if (res.status === 200) {
        await res.body?.cancel().catch(() => {})
        return true
      }
      await res.body?.cancel().catch(() => {})
      // Only retry transient server / rate-limit errors; 4xx (such as 404)
      // is a definitive miss.
      if (res.status < 500 && res.status !== 429) {
        return false
      }
    } catch {
      // Retry transient network errors (e.g. ECONNRESET, ETIMEDOUT).
    }
    if (attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)))
    }
  }
  return false
}

export async function getRepoInfo(
  url: URL,
  examplePath?: string
): Promise<RepoInfo | undefined> {
  const [, username, name, t, _branch, ...file] = url.pathname.split('/')
  const filePath = examplePath ? examplePath.replace(/^\//, '') : file.join('/')

  if (
    // Support repos whose entire purpose is to be a Next.js example, e.g.
    // https://github.com/:username/:my-cool-nextjs-example-repo-name.
    t === undefined ||
    // Support GitHub URL that ends with a trailing slash, e.g.
    // https://github.com/:username/:my-cool-nextjs-example-repo-name/
    // In this case "t" will be an empty string while the next part "_branch" will be undefined
    (t === '' && _branch === undefined)
  ) {
    try {
      const infoResponse = await fetch(
        `https://api.github.com/repos/${username}/${name}`,
        { signal: AbortSignal.timeout(15_000) }
      )
      if (infoResponse.status !== 200) {
        await infoResponse.body?.cancel().catch(() => {})
        return
      }

      const info = await infoResponse.json()
      return { username, name, branch: info['default_branch'], filePath }
    } catch {
      return
    }
  }

  // If examplePath is available, the branch name takes the entire path
  const branch = examplePath
    ? `${_branch}/${file.join('/')}`.replace(new RegExp(`/${filePath}|/$`), '')
    : _branch

  if (username && name && branch && t === 'tree') {
    return { username, name, branch, filePath }
  }
}

export function hasRepo({
  username,
  name,
  branch,
  filePath,
}: RepoInfo): Promise<boolean> {
  // Avoid GitHub's low unauthenticated API rate limit. create-next-app only
  // needs to verify that the example's package.json can be downloaded.
  const packagePath = `${filePath ? `${filePath}/` : ''}package.json`

  return isUrlOk(
    `https://raw.githubusercontent.com/${username}/${name}/${branch}/${packagePath}`
  )
}

export function existsInRepo(nameOrUrl: string): Promise<boolean> {
  try {
    const url = new URL(nameOrUrl)
    return isUrlOk(url.href)
  } catch {
    return isUrlOk(
      `https://api.github.com/repos/vercel/next.js/contents/examples/${encodeURIComponent(
        nameOrUrl
      )}`
    )
  }
}

export async function downloadTarStream(url: string) {
  // Bound connection/response-header wait without cutting off slow streaming
  // of large repository tarballs once headers arrive.
  const controller = new AbortController()
  const timeout = setTimeout(() => {
    controller.abort(new Error(`Timed out downloading: ${url}`))
  }, 30_000)

  let res: Response
  try {
    res = await fetch(url, { signal: controller.signal })
  } finally {
    clearTimeout(timeout)
  }

  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`Failed to download: ${url} (status ${res.status})`)
  }

  return Readable.fromWeb(res.body as import('stream/web').ReadableStream)
}

export async function downloadAndExtractRepo(
  root: string,
  { username, name, branch, filePath }: RepoInfo
) {
  let rootPath: string | null = null
  await pipeline(
    await downloadTarStream(
      `https://codeload.github.com/${username}/${name}/tar.gz/${branch}`
    ),
    x({
      cwd: root,
      strip: filePath ? filePath.split('/').length + 1 : 1,
      filter: (p: string) => {
        // Convert Windows path separators to POSIX style
        const posixPath = p.split(sep).join(posix.sep)

        // Determine the unpacked root path dynamically instead of hardcoding to the fetched repo's name / branch.
        // This avoids the condition when the repository has been renamed, and the old repository name is used to fetch the example.
        // The tar download will work as it is redirected automatically, but the root directory of the extracted
        // example will be the new, renamed name instead of the name used to fetch the example, breaking the filter.
        if (rootPath === null) {
          const pathSegments = posixPath.split(posix.sep)
          rootPath = pathSegments.length ? pathSegments[0] : null
        }

        return posixPath.startsWith(
          `${rootPath}${filePath ? `/${filePath}/` : '/'}`
        )
      },
    })
  )
}

const TESTING_RETRY_EXAMPLE = '__internal-testing-retry'
const TESTING_PARTIAL_DOWNLOAD_EXAMPLE = '__internal-testing-partial-download'

/**
 * Internal example names that simulate a failed download for the CLI tests.
 * The partial download writes into the target directory, so it is only
 * available in the test environment.
 */
export function isInternalTestingExample(name: string): boolean {
  return (
    name === TESTING_RETRY_EXAMPLE ||
    (name === TESTING_PARTIAL_DOWNLOAD_EXAMPLE &&
      Boolean(process.env.NEXT_PRIVATE_TEST_VERSION))
  )
}

export async function downloadAndExtractExample(root: string, name: string) {
  if (name === TESTING_RETRY_EXAMPLE) {
    throw new Error('This is an internal example for testing the CLI.')
  }
  if (isInternalTestingExample(name)) {
    // Simulates a download that fails after extracting some files. `mkdir`
    // without `recursive` and the `wx` flag never reuse an existing entry.
    await mkdir(join(root, 'components'))
    await writeFile(join(root, 'components', 'partial.js'), '', { flag: 'wx' })
    throw new Error('This is an internal example for testing the CLI.')
  }

  await pipeline(
    await downloadTarStream(
      'https://codeload.github.com/vercel/next.js/tar.gz/canary'
    ),
    x({
      cwd: root,
      strip: 2 + name.split('/').length,
      filter: (p) => p.includes(`next.js-canary/examples/${name}/`),
    })
  )
}
