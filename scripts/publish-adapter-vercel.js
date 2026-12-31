#!/usr/bin/env node
// @ts-check

const execa = require('execa')
const fs = require('node:fs/promises')
const path = require('node:path')

const EXPECTED_PACKAGE_NAME = '@next-community/adapter-vercel'
const repoRoot = path.resolve(__dirname, '..')
const adapterPackageJsonPath = path.join(
  repoRoot,
  'packages',
  'adapter-vercel',
  'package.json'
)
const preStatePath = path.join(repoRoot, '.changeset', 'pre.json')

/**
 * Reads `.changeset/pre.json` to determine the npm dist-tag for publishing.
 * In Changesets pre mode, publishes go under `pre.tag` (e.g. `beta`);
 * otherwise they go under `latest`.
 *
 * @returns {Promise<string>}
 */
async function resolveDistTag() {
  try {
    const raw = await fs.readFile(preStatePath, 'utf8')
    const preState = JSON.parse(raw)
    if (
      preState &&
      preState.mode === 'pre' &&
      typeof preState.tag === 'string' &&
      preState.tag.length > 0
    ) {
      return preState.tag
    }
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
      throw error
    }
  }
  return 'latest'
}

/**
 * Checks whether `<name>@<version>` is already published on npm.
 *
 * @param {string} name
 * @param {string} version
 * @returns {Promise<boolean>}
 */
async function isAlreadyPublished(name, version) {
  const result = await execa('npm', ['view', `${name}@${version}`, 'version'], {
    cwd: repoRoot,
    reject: false,
  })
  if (result.exitCode === 0 && result.stdout.trim() === version) {
    return true
  }
  const combinedOutput = `${result.stdout}\n${result.stderr}`
  if (
    combinedOutput.includes('E404') ||
    combinedOutput.includes('404 Not Found')
  ) {
    return false
  }
  throw new Error(
    `Failed to check npm registry for ${name}@${version} (exit ${result.exitCode}): ${combinedOutput.trim()}`
  )
}

/**
 * Writes the Changesets v2 `CHANGESETS_OUTPUT` NDJSON file when invoked by
 * `changesets/action`.
 *
 * @param {Array<{ type: 'git-tag', tag: string, packageName: string }>} events
 */
async function writeChangesetsOutput(events) {
  const outputPath = process.env.CHANGESETS_OUTPUT
  if (!outputPath) {
    return
  }
  const content = events.map((event) => `${JSON.stringify(event)}\n`).join('')
  await fs.writeFile(outputPath, content, 'utf8')
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const manifest = JSON.parse(await fs.readFile(adapterPackageJsonPath, 'utf8'))

  if (manifest.name !== EXPECTED_PACKAGE_NAME) {
    throw new Error(
      `Expected ${EXPECTED_PACKAGE_NAME} in ${adapterPackageJsonPath}, found ${manifest.name}`
    )
  }

  const version = manifest.version
  if (typeof version !== 'string' || version.length === 0) {
    throw new Error(`Invalid version in ${adapterPackageJsonPath}`)
  }

  if (await isAlreadyPublished(manifest.name, version)) {
    console.log(
      `${manifest.name}@${version} is already published on npm; skipping.`
    )
    await writeChangesetsOutput([])
    return
  }

  const distTag = await resolveDistTag()
  const publishArgs = [
    '--filter',
    manifest.name,
    'publish',
    '--access',
    'public',
    '--no-git-checks',
    '--ignore-scripts',
    '--provenance',
    '--tag',
    distTag,
    ...(dryRun ? ['--dry-run'] : []),
  ]

  console.log(
    `Publishing ${manifest.name}@${version} under dist-tag "${distTag}"${dryRun ? ' (dry run)' : ''}`
  )
  await execa('pnpm', publishArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
  })

  await writeChangesetsOutput([
    {
      type: 'git-tag',
      tag: `${manifest.name}@${version}`,
      packageName: manifest.name,
    },
  ])
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
