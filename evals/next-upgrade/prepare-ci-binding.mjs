import { execFileSync } from 'node:child_process'
import { createWriteStream, readFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import {
  createPreviewBuildsReadTokenGetter,
  previewTarballUrl,
  waitForPreviewTarball,
} from '../../scripts/wait-for-preview-tarball.mjs'

const name = '@next/swc-linux-x64-gnu'
const { version } = JSON.parse(
  readFileSync(new URL('../../packages/next/package.json', import.meta.url))
)
const published = await fetch(`https://registry.npmjs.org/${name}/${version}`, {
  method: 'HEAD',
})
if (published.status === 404) {
  // A release can bump the workspace version without publishing it to npm.
  // Use the PR's Linux binary in that case; never substitute a different canary.
  const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
  const previewBuildsBaseUrl = process.env.NEXT_TEST_PREVIEW_BUILDS_BASE_URL
  const getReadToken = createPreviewBuildsReadTokenGetter()
  await waitForPreviewTarball({
    commitSha,
    previewBuildsBaseUrl,
    packageName: name,
    getReadToken,
    timeoutMs: 30 * 60_000,
  })
  const token = await getReadToken()
  const response = await fetch(
    previewTarballUrl(previewBuildsBaseUrl, commitSha, name),
    {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    }
  )
  if (!response.ok || !response.body) {
    throw new Error(
      `Unable to download ${name} for ${commitSha}: HTTP ${response.status}`
    )
  }
  const tarball = join(process.env.RUNNER_TEMP, 'next-upgrade-swc.tgz')
  await pipeline(response.body, createWriteStream(tarball))
  const manifest = JSON.parse(
    execFileSync('tar', ['-xOzf', tarball, 'package/package.json'], {
      encoding: 'utf8',
    })
  )
  const previewSha = /-preview-([a-f0-9]{7,40})-\d{8}$/.exec(
    manifest.version
  )?.[1]
  if (
    manifest.name !== name ||
    !previewSha ||
    !commitSha.startsWith(previewSha)
  ) {
    throw new Error(
      `Expected ${name} built for ${commitSha}, got ${manifest.name}@${manifest.version}`
    )
  }
  appendFileSync(
    process.env.GITHUB_ENV,
    `NEXT_UPGRADE_EVAL_SWC_TARBALL=${tarball}\n`
  )
} else if (!published.ok) {
  throw new Error(
    `Unable to check ${name}@${version} on npm: HTTP ${published.status}`
  )
}
