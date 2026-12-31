import * as os from 'os'
import globby from 'globby'
import prompts from 'prompts'
import fs from 'fs'
import {
  satisfies as satisfiesVersionRange,
  compare as compareVersions,
  major,
  minor,
  validRange,
} from 'semver'
import { execSync } from 'child_process'
import findUp from 'find-up'
import path from 'path'
import pc from 'picocolors'
import {
  getPkgManager,
  getPnpmMajorVersion,
  addPackageDependency,
  runInstallation,
} from '../lib/handle-package'
import { runTransform } from './transform'
import { onCancel, TRANSFORMER_INQUIRER_CHOICES } from '../lib/utils'
import { refreshAgentRulesBlock } from '../lib/agents-md'
import { eslintSpecifierSatisfiesPeer } from '../lib/eslint-specifier'
import { BadInput } from './shared'

type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun'

const optionalNextjsPackages = [
  'create-next-app',
  'eslint-config-next',
  '@next/bundle-analyzer',
  '@next/codemod',
  '@next/env',
  '@next/eslint-plugin-next',
  '@next/mcp',
  '@next/mdx',
  '@next/plugin-storybook',
  '@next/polyfill-module',
  '@next/polyfill-nomodule',
  '@next/swc',
  '@next/react-refresh-utils',
  '@next/third-parties',
]

/**
 * @param query
 * @example loadHighestNPMVersionMatching("react@^18.3.0 || ^19.0.0") === Promise<"19.0.0">
 */
async function loadHighestNPMVersionMatching(query: string) {
  const versionsJSON = execSync(
    `npm --silent view "${query}" --json --field version`,
    { encoding: 'utf-8' }
  )
  const versionOrVersions = JSON.parse(versionsJSON)
  if (versionOrVersions.length < 1) {
    throw new Error(
      `Found no React versions matching "${query}". This is a bug in the upgrade tool.`
    )
  }
  // npm-view returns an array if there are multiple versions matching the query.
  if (Array.isArray(versionOrVersions)) {
    // The last entry will be the latest version published.
    // But we want the highest version.
    versionOrVersions.sort(compareVersions)
    return versionOrVersions[versionOrVersions.length - 1]
  }
  return versionOrVersions
}

function endMessage(targetNextVersion: string) {
  console.log()
  if (major(targetNextVersion) === 15) {
    console.log(
      pc.white(
        pc.bold(
          `Please review the local changes and read the Next.js 15 migration guide to complete the migration.`
        )
      )
    )
    console.log(
      pc.underline(
        'https://nextjs.org/docs/canary/app/building-your-application/upgrading/version-15'
      )
    )
  }
}

const cwd = process.cwd()

/**
 * Resolves semantic version keywords (patch, minor, major) to npm version queries.
 * - patch: latest patch within current minor (e.g., 15.0.x -> 15.0.y)
 * - minor: latest minor within current major (e.g., 15.0.x -> 15.1.x)
 * - major: latest stable version (equivalent to "latest")
 */
function resolveSemanticRevision(
  revision: string,
  installedVersion: string
): string {
  const installedMajor = major(installedVersion)
  const installedMinor = minor(installedVersion)

  switch (revision) {
    case 'patch':
      // ~15.0.0 matches >=15.0.0 <15.1.0
      return `~${installedMajor}.${installedMinor}.0`
    case 'minor':
      // ^15.0.0 matches >=15.0.0 <16.0.0
      return `^${installedMajor}.0.0`
    case 'major':
      return 'latest'
    default:
      return revision
  }
}

export async function runUpgrade(
  revision: string | undefined,
  options: {
    verbose: boolean
    yes?: boolean
    skipAdoption?: boolean
    skipReactUpgrade: boolean | undefined
    skipEslintUpgrade: boolean | undefined
  }
): Promise<void> {
  const { verbose } = options
  const nonInteractive = options.yes === true || !process.stdin.isTTY
  if (nonInteractive) {
    console.log(
      `  Running in non-interactive mode. Every prompt will accept its default.`
    )
  }
  const appPackageJsonPath = path.resolve(cwd, 'package.json')
  let appPackageJson = JSON.parse(fs.readFileSync(appPackageJsonPath, 'utf8'))

  const installedNextVersion = getInstalledNextVersion()

  // Resolve semantic keywords to npm version queries
  const resolvedRevision = resolveSemanticRevision(
    revision ?? 'minor',
    installedNextVersion
  )

  if (options.verbose) {
    console.log(`  Resolved upgrade target: ${resolvedRevision}`)
  }

  let targetNextPackageJson: {
    version: string
    peerDependencies: Record<string, string>
  }

  try {
    // First, find the highest matching version
    const versionsJSON = execSync(
      `npm --silent view "next@${resolvedRevision}" --json --field version`,
      { encoding: 'utf-8' }
    )
    const versionOrVersions = JSON.parse(versionsJSON)
    let targetVersion: string
    if (Array.isArray(versionOrVersions)) {
      versionOrVersions.sort(compareVersions)
      targetVersion = versionOrVersions[versionOrVersions.length - 1]
    } else {
      targetVersion = versionOrVersions
    }

    if (options.verbose) {
      console.log(`  Target version: ${targetVersion}`)
    }

    // Then fetch the full package info for that specific version
    const targetNextPackage = execSync(
      `npm --silent view "next@${targetVersion}" --json`,
      { encoding: 'utf-8' }
    )
    targetNextPackageJson = JSON.parse(targetNextPackage)
  } catch (e) {
    if (options.verbose) {
      console.error('  Error fetching package info:', e)
    }
  }

  const validRevision =
    targetNextPackageJson !== null &&
    typeof targetNextPackageJson === 'object' &&
    'version' in targetNextPackageJson &&
    'peerDependencies' in targetNextPackageJson
  if (!validRevision) {
    throw new BadInput(
      `Invalid revision provided: "${revision ?? 'minor'}" (resolved to "${resolvedRevision}"). Please provide a valid Next.js version, dist-tag (e.g. "latest", "canary", "rc"), or upgrade type ("patch", "minor", "major").\nCheck available versions at https://www.npmjs.com/package/next?activeTab=versions.`
    )
  }

  const targetNextVersion = targetNextPackageJson.version

  if (compareVersions(installedNextVersion, targetNextVersion) === 0) {
    console.log(
      `${pc.green('✓')} Current Next.js version is already on the target version "v${targetNextVersion}".`
    )
    endMessage(targetNextVersion)
    return
  }
  if (compareVersions(installedNextVersion, targetNextVersion) > 0) {
    console.log(
      `${pc.green('✓')} Current Next.js version is higher than the target version "v${targetNextVersion}".`
    )
    endMessage(targetNextVersion)
    return
  }

  const installedReactVersion = getInstalledReactVersion(cwd, appPackageJson)
  // Align the prefix spaces
  console.log(`  Detected installed versions:`)
  console.log(`  - React: v${installedReactVersion}`)
  console.log(`  - Next.js: v${installedNextVersion}`)
  let shouldStayOnReact18 = false

  const usesAppDir = isUsingAppDir(cwd)
  const usesPagesDir = isUsingPagesDir(cwd)

  const isPureAppRouter = usesAppDir && !usesPagesDir
  const isMixedApp = usesPagesDir && usesAppDir
  if (
    // From release v14.3.0-canary.45, Next.js expects the React version to be 19.0.0-beta.0
    // If the user is on a version higher than this but is still on React 18, we ask them
    // if they still want to stay on React 18 after the upgrade.
    // IF THE USER USES APP ROUTER, we expect them to upgrade React to > 19.0.0-beta.0,
    // we should only let the user stay on React 18 if they are using pure Pages Router.
    // x-ref(PR): https://github.com/vercel/next.js/pull/65058
    // x-ref(release): https://github.com/vercel/next.js/releases/tag/v14.3.0-canary.45
    compareVersions(targetNextVersion, '14.3.0-canary.45') >= 0 &&
    installedReactVersion.startsWith('18') &&
    !options.skipReactUpgrade &&
    // Pure App Router always uses React 19
    // The mixed case is tricky to handle from a types perspective.
    // We'll recommend to upgrade in the prompt but users can decide to try 18.
    !isPureAppRouter
  ) {
    if (nonInteractive) {
      // Default: upgrade React past 18.
      shouldStayOnReact18 = false
    } else {
      const shouldStayOnReact18Res = await prompts(
        {
          type: 'confirm',
          name: 'shouldStayOnReact18',
          message:
            `Do you prefer to stay on React 18?` +
            (isMixedApp
              ? " Since you're using both pages/ and app/, we recommend upgrading React to use a consistent version throughout your app."
              : ''),
          initial: false,
          active: 'Yes',
          inactive: 'No',
        },
        { onCancel }
      )
      shouldStayOnReact18 = shouldStayOnReact18Res.shouldStayOnReact18
    }
  }

  // We're resolving a specific version here to avoid including "ugly" version queries
  // in the manifest.
  // E.g. in peerDependencies we could have `^18.2.0 || ^19.0.0 || 20.0.0-canary`
  // If we'd just `npm add` that, the manifest would read the same version query.
  // This is basically a `npm --save-exact react@$versionQuery` that works for every package manager.
  const targetReactVersion = options.skipReactUpgrade
    ? installedReactVersion
    : shouldStayOnReact18
      ? '18.3.1'
      : await loadHighestNPMVersionMatching(
          `react@${targetNextPackageJson.peerDependencies['react']}`
        )

  if (
    compareVersions(targetNextVersion, '15.0.0-canary') >= 0 &&
    compareVersions(targetNextVersion, '16.0.0-canary') < 0
  ) {
    await suggestTurbopack(appPackageJson, targetNextVersion, nonInteractive)
  }

  const codemods = await suggestCodemods(
    installedNextVersion,
    targetNextVersion,
    nonInteractive,
    options.skipAdoption
  )
  const packageManager: PackageManager = getPkgManager(cwd)

  let shouldRunReactCodemods = false
  let shouldRunReactTypesCodemods = false
  let execCommand = 'npx --yes'
  // The following React codemods are for React 19
  if (
    !options.skipReactUpgrade &&
    !shouldStayOnReact18 &&
    compareVersions(targetReactVersion, '19.0.0-0') >= 0 &&
    compareVersions(installedReactVersion, '19.0.0-0') < 0
  ) {
    shouldRunReactCodemods = await suggestReactCodemods(nonInteractive)
    if (hasTypeScriptProject(cwd, appPackageJson)) {
      shouldRunReactTypesCodemods =
        await suggestReactTypesCodemods(nonInteractive)
    }

    execCommand = getNpxCommand(packageManager)
  }

  fs.writeFileSync(appPackageJsonPath, JSON.stringify(appPackageJson, null, 2))

  const dependenciesToInstall: [string, string][] = []
  const devDependenciesToInstall: [string, string][] = []

  const allDependencies = {
    ...appPackageJson.dependencies,
    ...appPackageJson.devDependencies,
  }

  const versionMapping: Record<string, { version: string; required: boolean }> =
    {
      next: { version: targetNextVersion, required: true },
    }

  // Recovery retries must preserve the repaired React declarations and pins.
  if (!options.skipReactUpgrade) {
    Object.assign(versionMapping, {
      react: { version: targetReactVersion, required: true },
      'react-dom': { version: targetReactVersion, required: true },
      'react-is': { version: targetReactVersion, required: false },
    })
  }

  for (const optionalNextjsPackage of optionalNextjsPackages) {
    // Preserve the lint stack together; its newer config can require newer ESLint.
    if (
      options.skipEslintUpgrade &&
      (optionalNextjsPackage === 'eslint-config-next' ||
        optionalNextjsPackage === '@next/eslint-plugin-next')
    ) {
      continue
    }

    versionMapping[optionalNextjsPackage] = {
      version: targetNextVersion,
      required: false,
    }
  }

  if (
    !options.skipReactUpgrade &&
    (targetReactVersion.startsWith('19.0.0-canary') ||
      targetReactVersion.startsWith('19.0.0-beta') ||
      targetReactVersion.startsWith('19.0.0-rc'))
  ) {
    const [targetReactTypesVersion, targetReactDOMTypesVersion] =
      await Promise.all([
        loadHighestNPMVersionMatching(`types-react@rc`),
        loadHighestNPMVersionMatching(`types-react-dom@rc`),
      ])
    if (allDependencies['@types/react']) {
      versionMapping['@types/react'] = {
        version: `npm:types-react@${targetReactTypesVersion}`,
        required: false,
      }
    }
    if (allDependencies['@types/react-dom']) {
      versionMapping['@types/react-dom'] = {
        version: `npm:types-react-dom@${targetReactDOMTypesVersion}`,
        required: false,
      }
    }
  } else if (!options.skipReactUpgrade) {
    const [targetReactTypesVersion, targetReactDOMTypesVersion] =
      await Promise.all([
        loadHighestNPMVersionMatching(
          `@types/react@${targetNextPackageJson.peerDependencies['react']}`
        ),
        loadHighestNPMVersionMatching(
          `@types/react-dom@${targetNextPackageJson.peerDependencies['react']}`
        ),
      ])

    if (allDependencies['@types/react']) {
      versionMapping['@types/react'] = {
        version: targetReactTypesVersion,
        required: false,
      }
    }
    if (allDependencies['@types/react-dom']) {
      versionMapping['@types/react-dom'] = {
        version: targetReactDOMTypesVersion,
        required: false,
      }
    }
  }

  // Bump `eslint` alongside `eslint-config-next` so the install doesn't fail
  // on a peer-dep mismatch. e.g. `eslint-config-next@16.x` requires
  // `eslint@>=9`, but a project upgrading from Next 15 will still have
  // `eslint@^8` from create-next-app. Skip silently if anything goes wrong;
  // the worst case is the user hits the same peer-dep error they would have
  // without this bump.
  //
  // Only act when the project is actually using `eslint-config-next` — we
  // don't want to silently upgrade eslint majors for projects that use
  // eslint for unrelated reasons. Likewise, leave an `eslint` specifier alone
  // when it already satisfies the peer range (e.g. a project that opted into
  // ESLint 10), so the upgrade never changes a compatible ESLint major.
  if (
    !options.skipEslintUpgrade &&
    allDependencies['eslint'] &&
    allDependencies['eslint-config-next']
  ) {
    try {
      const eslintConfigNextPeerDepsJSON = execSync(
        `npm --silent view "eslint-config-next@${targetNextVersion}" peerDependencies --json`,
        { encoding: 'utf-8' }
      )
      const eslintConfigNextPeerDeps =
        eslintConfigNextPeerDepsJSON.trim() === ''
          ? {}
          : JSON.parse(eslintConfigNextPeerDepsJSON)
      const eslintRange = eslintConfigNextPeerDeps?.eslint
      if (
        eslintRange &&
        !eslintSpecifierSatisfiesPeer(allDependencies['eslint'], eslintRange)
      ) {
        // TODO: Target ESLint 10 once eslint-config-next's plugins, especially
        // eslint-plugin-react, support its API removals (e.g. context.getFilename).
        const cappedRange = eslintRange
          .split('||')
          .map((range) => `${range.trim()} <10`)
          .join(' || ')
        const targetEslintVersion = await loadHighestNPMVersionMatching(
          `eslint@${cappedRange}`
        )
        versionMapping['eslint'] = {
          version: targetEslintVersion,
          required: false,
        }
      }
    } catch (e) {
      if (verbose) {
        console.warn(
          `  Could not determine eslint peer range from eslint-config-next@${targetNextVersion}. Leaving eslint version alone.`,
          e
        )
      }
    }
  }

  // Even though we only need those if we alias `@types/react` to types-react,
  // we still do it out of safety due to https://github.com/microsoft/DefinitelyTyped-tools/issues/433.
  const overrides: Record<string, string> = {}

  if (!options.skipReactUpgrade && allDependencies['@types/react']) {
    overrides['@types/react'] = versionMapping['@types/react'].version
  }
  if (!options.skipReactUpgrade && allDependencies['@types/react-dom']) {
    overrides['@types/react-dom'] = versionMapping['@types/react-dom'].version
  }

  writeOverridesField(appPackageJson, packageManager, overrides)

  for (const [packageName, { version, required }] of Object.entries(
    versionMapping
  )) {
    if (appPackageJson.devDependencies?.[packageName]) {
      devDependenciesToInstall.push([packageName, version])
    } else if (required || appPackageJson.dependencies?.[packageName]) {
      dependenciesToInstall.push([packageName, version])
    }
  }

  console.log(
    `Upgrading your project to ${pc.blue('Next.js ' + targetNextVersion)}...`
  )

  for (const [dep, version] of dependenciesToInstall) {
    addPackageDependency(appPackageJson, dep, version, false)
  }
  for (const [dep, version] of devDependenciesToInstall) {
    addPackageDependency(appPackageJson, dep, version, true)
  }

  fs.writeFileSync(
    appPackageJsonPath,
    JSON.stringify(appPackageJson, null, 2) +
      // Common IDE formatters would add a newline as well.
      os.EOL
  )

  runInstallation(packageManager, { cwd })

  // Opting out skips the lint migration as well as its dependency upgrades.
  const selectedCodemods = codemods.filter(
    (codemod) =>
      !options.skipEslintUpgrade || codemod !== 'next-lint-to-eslint-cli'
  )
  if (selectedCodemods.length !== codemods.length) {
    console.log(
      'Skipping next-lint-to-eslint-cli. Complete any required lint migration manually before verification.'
    )
  }
  for (const codemod of selectedCodemods) {
    await runTransform(codemod, cwd, {
      force: true,
      verbose,
      nonInteractive,
    })
  }

  // To reduce user-side burden of selecting which codemods to run as it needs additional
  // understanding of the codemods, we run all of the applicable codemods.
  if (shouldRunReactCodemods) {
    // https://react.dev/blog/2024/04/25/react-19-upgrade-guide#run-all-react-19-codemods
    // `--no-interactive` skips the interactive prompt that asks for confirmation
    // https://github.com/codemod-com/codemod/blob/c0cf00d13161a0ec0965b6cc6bc5d54076839cc8/apps/cli/src/flags.ts#L160
    // `--allow-dirty` is required because the upgrade above modified package.json
    // and the lockfile; the recipe refuses to run on a dirty tree otherwise.
    try {
      execSync(
        `${execCommand} codemod@latest react/19/migration-recipe --no-interactive --allow-dirty`,
        { stdio: 'inherit' }
      )
    } catch (error) {
      // TODO: Remove this fallback once codemod publishes a Linux binary that
      // supports the glibc versions used by our upgrade environments.
      console.warn(
        new Error(
          `${pc.yellow('⚠')} The React 19 codemod could not run. Continue the upgrade and review the React 19 migration guide manually.`,
          { cause: error }
        )
      )
    }
  }

  if (shouldRunReactTypesCodemods) {
    // https://react.dev/blog/2024/04/25/react-19-upgrade-guide#typescript-changes
    // `--yes` skips prompts and applies all codemods automatically
    // https://github.com/eps1lon/types-react-codemod/blob/8463103233d6b70aad3cd6bee1814001eae51b28/README.md?plain=1#L52
    // Exclude JavaScript files so TypeScript-only transforms (such as
    // `react-prop-types-typescript`) never inject TS syntax into `.js`/`.jsx`.
    try {
      execSync(buildReactTypesCodemodCommand(execCommand), {
        stdio: 'inherit',
      })
    } catch (error) {
      console.warn(
        new Error(
          `${pc.yellow('⚠')} The React 19 Types codemod could not run. Continue the upgrade and review the React 19 TypeScript changes manually.`,
          { cause: error }
        )
      )
    }
  }
  console.log() // new line
  if (selectedCodemods.length > 0) {
    console.log(`${pc.green('✔')} Codemods have been applied successfully.`)
  }

  try {
    if (refreshAgentRulesBlock(cwd) === 'refreshed') {
      console.log(
        `${pc.green('✔')} Refreshed the managed agent-rules block in AGENTS.md to match the upgraded Next.js.`
      )
    }
  } catch {
    // The block refresh is best-effort — never fail the upgrade over it.
  }

  warnDependenciesOutOfRange(appPackageJson, versionMapping)

  endMessage(targetNextVersion)
}

function getInstalledNextVersion(): string {
  try {
    return require(
      require.resolve('next/package.json', {
        paths: [cwd],
      })
    ).version
  } catch (error) {
    throw new BadInput(
      `Failed to get the installed Next.js version at "${cwd}".\nIf you're using a monorepo, please run this command from the Next.js app directory.`,
      {
        cause: error,
      }
    )
  }
}

function classifyReactNpmSpecifier(
  specifier: string
): 'official-react' | 'non-react-alias' | 'ambiguous-tag-or-alias' {
  const target = specifier.slice('npm:'.length).trim()
  if (!target) {
    return 'non-react-alias'
  }
  // Yarn's version-only `npm:` protocol (e.g. `npm:^19.1.0`, `npm:19.1.0`)
  // installs the declared package (`react`) itself rather than aliasing
  // another package.
  if (validRange(target) !== null) {
    return 'official-react'
  }

  const versionSeparatorIndex = target.startsWith('@')
    ? target.indexOf('@', 1)
    : target.indexOf('@')
  const packageName =
    versionSeparatorIndex === -1
      ? target
      : target.slice(0, versionSeparatorIndex)

  if (packageName === 'react') {
    return 'official-react'
  }

  // Scoped targets (`npm:@preact/compat`, `npm:@preact/compat@^17.1.1`) or
  // explicit `pkg@version` targets (`npm:preact-compat@3.19.0`) unambiguously
  // alias `react` to another package.
  if (target.startsWith('@') || versionSeparatorIndex !== -1) {
    return 'non-react-alias'
  }

  // Bare unscoped targets without `@` can be either a Yarn dist-tag for
  // `react` itself (e.g. `npm:latest`) or an unversioned alias (e.g.
  // `npm:preact-compat`). Let module resolution check `react/package.json`
  // first and surface the alias diagnostic if resolution fails.
  return 'ambiguous-tag-or-alias'
}

export function getInstalledReactVersion(
  projectDir: string = cwd,
  packageJson?: {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
): string {
  const declaredReact =
    packageJson?.dependencies?.react ?? packageJson?.devDependencies?.react
  const npmSpecifierKind =
    typeof declaredReact === 'string' && declaredReact.startsWith('npm:')
      ? classifyReactNpmSpecifier(declaredReact)
      : null

  if (npmSpecifierKind === 'non-react-alias') {
    throw new BadInput(
      `Detected npm alias "${declaredReact}" for "react" in "${projectDir}".\n` +
        `Next.js requires React 19 (official React packages rather than a compatibility alias such as @preact/compat). ` +
        `Replace the "react" / "react-dom" aliases with official React 19 packages before running \`@next/codemod upgrade\`.`
    )
  }

  let reactPackageJson: { name?: string; version?: string }
  try {
    reactPackageJson = require(
      require.resolve('react/package.json', {
        paths: [projectDir],
      })
    )
  } catch (error) {
    if (npmSpecifierKind === 'ambiguous-tag-or-alias') {
      throw new BadInput(
        `Detected npm alias "${declaredReact}" for "react" in "${projectDir}".\n` +
          `Next.js requires React 19 (official React packages rather than a compatibility alias such as @preact/compat). ` +
          `Replace the "react" / "react-dom" aliases with official React 19 packages before running \`@next/codemod upgrade\`.`,
        {
          cause: error,
        }
      )
    }
    throw new BadInput(
      `Failed to detect the installed React version in "${projectDir}".\nIf you're working in a monorepo, please run this command from the Next.js app directory.`,
      {
        cause: error,
      }
    )
  }

  if (reactPackageJson.name && reactPackageJson.name !== 'react') {
    throw new BadInput(
      `Resolved "react" to "${reactPackageJson.name}@${reactPackageJson.version ?? 'unknown'}" in "${projectDir}".\n` +
        `Next.js requires React 19 (official React packages rather than a compatibility alias such as @preact/compat). ` +
        `Replace the "react" / "react-dom" aliases with official React 19 packages before running \`@next/codemod upgrade\`.`
    )
  }

  if (!reactPackageJson.version) {
    throw new BadInput(
      `Failed to detect the installed React version in "${projectDir}".\nIf you're working in a monorepo, please run this command from the Next.js app directory.`
    )
  }

  return reactPackageJson.version
}

function hasCustomTsConfigInNextConfig(projectDir: string): boolean {
  for (const configName of [
    'next.config.ts',
    'next.config.mts',
    'next.config.js',
    'next.config.mjs',
    'next.config.cjs',
  ]) {
    const configPath = path.resolve(projectDir, configName)
    if (!fs.existsSync(configPath)) {
      continue
    }
    if (configName.endsWith('.ts') || configName.endsWith('.mts')) {
      return true
    }
    try {
      const content = fs.readFileSync(configPath, 'utf8')
      if (/\btsconfigPath\s*:/.test(content)) {
        return true
      }
    } catch {
      // Ignore unreadable next.config.* files.
    }
  }
  return false
}

function hasTsConfigFile(projectDir: string): boolean {
  if (fs.existsSync(path.resolve(projectDir, 'tsconfig.json'))) {
    return true
  }
  try {
    return fs
      .readdirSync(projectDir)
      .some(
        (entry) =>
          (entry.startsWith('tsconfig.') && entry.endsWith('.json')) ||
          entry.endsWith('.tsconfig.json')
      )
  } catch {
    return false
  }
}

export function hasTypeScriptProject(
  projectDir: string,
  packageJson?: {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
): boolean {
  if (
    packageJson?.dependencies?.typescript ||
    packageJson?.devDependencies?.typescript ||
    hasTsConfigFile(projectDir) ||
    hasCustomTsConfigInNextConfig(projectDir)
  ) {
    return true
  }

  const hasReactTypesDep = Boolean(
    packageJson?.dependencies?.['@types/react'] ||
    packageJson?.devDependencies?.['@types/react'] ||
    packageJson?.dependencies?.['@types/react-dom'] ||
    packageJson?.devDependencies?.['@types/react-dom']
  )
  if (hasReactTypesDep) {
    try {
      require.resolve('typescript/package.json', { paths: [projectDir] })
      return true
    } catch {
      return false
    }
  }

  return false
}

export function buildReactTypesCodemodCommand(execCommand: string): string {
  return `${execCommand} types-react-codemod@latest --yes --ignore-pattern "**/{node_modules/**,*.js,*.jsx,*.mjs,*.cjs}" preset-19 .`
}

function isUsingPagesDir(projectPath: string): boolean {
  return (
    fs.existsSync(path.resolve(projectPath, 'pages')) ||
    fs.existsSync(path.resolve(projectPath, 'src/pages'))
  )
}
function isUsingAppDir(projectPath: string): boolean {
  return (
    fs.existsSync(path.resolve(projectPath, 'app')) ||
    fs.existsSync(path.resolve(projectPath, 'src/app'))
  )
}

/*
 * Heuristics are used to determine whether to Turbopack is enabled or not and
 * to determine how to update the dev script.
 *
 * 1. If the dev script contains `--turbopack` option, we assume that Turbopack is
 *    already enabled.
 * 2. If the dev script contains the string `next dev`, we replace it to
 *    `next dev --turbopack`.
 * 3. Otherwise, we ask the user to manually add `--turbopack` to their dev command,
 *    showing the current dev command as the initial value.
 */
async function suggestTurbopack(
  packageJson: any,
  targetNextVersion: string,
  nonInteractive: boolean
): Promise<void> {
  const devScript: string | undefined = packageJson.scripts?.['dev']
  // Turbopack flag was changed from `--turbo` to `--turbopack` in v15.0.1-canary.3
  // PR: https://github.com/vercel/next.js/pull/71657
  // Release: https://github.com/vercel/next.js/releases/tag/v15.0.1-canary.3
  const isAfterTurbopackFlagChange =
    compareVersions(targetNextVersion, '15.0.1-canary.3') >= 0
  const turboPackFlag = isAfterTurbopackFlagChange ? '--turbopack' : '--turbo'

  if (!devScript) {
    console.log(
      `${pc.yellow('⚠')} No "dev" script found in your package.json. Skipping Turbopack suggestion.`
    )
    return
  }

  if (devScript.includes('next dev')) {
    // covers "--turbopack" as well
    if (devScript.includes('--turbo')) {
      if (isAfterTurbopackFlagChange && !devScript.includes('--turbopack')) {
        console.log() // new line
        console.log(
          `${pc.green('✔')} Replaced "--turbo" with "--turbopack" in your dev script.`
        )
        console.log() // new line
        packageJson.scripts['dev'] = devScript.replace('--turbo', '--turbopack')
        return
      }
      return
    }

    let enable = true
    if (!nonInteractive) {
      const responseTurbopack = await prompts(
        {
          type: 'confirm',
          name: 'enable',
          message: `Enable Turbopack for ${pc.bold('next dev')}?`,
          initial: true,
        },
        { onCancel }
      )
      enable = responseTurbopack.enable
    }

    if (!enable) {
      return
    }

    packageJson.scripts['dev'] = devScript.replace(
      'next dev',
      `next dev ${turboPackFlag}`
    )
    return
  }

  console.log(
    `${pc.yellow('⚠')} Could not find "${pc.bold('next dev')}" in your dev script.`
  )

  if (nonInteractive) {
    // Without a TTY we can't ask the user for a replacement script.
    // Keep the existing dev script untouched.
    return
  }

  const responseCustomDevScript = await prompts(
    {
      type: 'text',
      name: 'customDevScript',
      message: `Please manually add "${turboPackFlag}" to your dev command.`,
      initial: devScript,
    },
    { onCancel }
  )

  packageJson.scripts['dev'] =
    responseCustomDevScript.customDevScript || devScript
}

async function suggestCodemods(
  initialNextVersion: string,
  targetNextVersion: string,
  nonInteractive: boolean,
  skipAdoption = false
): Promise<string[]> {
  // example:
  // codemod version: 15.0.0-canary.45
  // 14.3             -> 15.0.0-canary.45: apply
  // 14.3             -> 15.0.0-canary.44: don't apply
  // 15.0.0-canary.44 -> 15.0.0-canary.45: apply
  // 15.0.0-canary.45 -> 15.0.0-canary.46: don't apply
  // 15.0.0-canary.45 -> 15.0.0          : don't apply
  // 15.0.0-canary.44 -> 15.0.0          : apply
  const initialVersionIndex = TRANSFORMER_INQUIRER_CHOICES.findIndex(
    (codemod) => {
      return compareVersions(codemod.version, initialNextVersion) > 0
    }
  )
  if (initialVersionIndex === -1) {
    return []
  }

  let targetVersionIndex = TRANSFORMER_INQUIRER_CHOICES.findIndex(
    (codemod) => compareVersions(codemod.version, targetNextVersion) > 0
  )
  if (targetVersionIndex === -1) {
    targetVersionIndex = TRANSFORMER_INQUIRER_CHOICES.length
  }

  const relevantCodemods = TRANSFORMER_INQUIRER_CHOICES.slice(
    initialVersionIndex,
    targetVersionIndex
  ).filter((codemod) => !skipAdoption || !codemod.adoption)

  if (relevantCodemods.length === 0) {
    return []
  }

  if (nonInteractive) {
    // Default: apply every recommended codemod, matching `selected: true` below.
    const all = relevantCodemods.map(({ value }) => value)
    console.log(
      `  Applying all ${pc.blue('codemods')} recommended for your upgrade:\n` +
        all.map((value) => `    - ${value}`).join('\n')
    )
    return all
  }

  const { codemods } = await prompts(
    {
      type: 'multiselect',
      name: 'codemods',
      message: `The following ${pc.blue('codemods')} are recommended for your upgrade. Select the ones to apply.`,
      choices: relevantCodemods.reverse().map(({ title, value, version }) => {
        return {
          title: `(v${version}) ${value}`,
          description: title,
          value,
          selected: true,
        }
      }),
    },
    { onCancel }
  )

  return codemods
}

async function suggestReactCodemods(nonInteractive: boolean): Promise<boolean> {
  if (nonInteractive) {
    return true
  }
  const { runReactCodemod } = await prompts(
    {
      type: 'confirm',
      name: 'runReactCodemod',
      message: 'Would you like to run the React 19 upgrade codemod?',
      initial: true,
    },
    { onCancel }
  )

  return runReactCodemod
}

async function suggestReactTypesCodemods(
  nonInteractive: boolean
): Promise<boolean> {
  if (nonInteractive) {
    return true
  }
  const { runReactTypesCodemod } = await prompts(
    {
      type: 'confirm',
      name: 'runReactTypesCodemod',
      message: 'Would you like to run the React 19 Types upgrade codemod?',
      initial: true,
    },
    { onCancel }
  )

  return runReactTypesCodemod
}

function matchesWorkspacePatterns(
  workspaceRootDir: string,
  targetDirs: string[],
  patterns: unknown[]
): boolean {
  const normalizedTargets = targetDirs
    .map((dir) =>
      path
        .relative(workspaceRootDir, dir)
        .replace(/\\/g, '/')
        .replace(/\/+$/, '')
    )
    .filter((rel) => Boolean(rel) && !rel.startsWith('..'))
  if (normalizedTargets.length === 0) {
    return false
  }

  const normalizedPatterns: string[] = []
  for (const rawPattern of patterns) {
    if (typeof rawPattern !== 'string') {
      continue
    }
    const trimmed = rawPattern.trim()
    if (!trimmed) {
      continue
    }
    const isNegated = trimmed.startsWith('!')
    const body = (isNegated ? trimmed.slice(1) : trimmed)
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '')
    if (!body) {
      continue
    }
    normalizedPatterns.push(isNegated ? `!${body}` : body)
  }

  if (!normalizedPatterns.some((p) => !p.startsWith('!'))) {
    return false
  }

  const maxDepth = Math.max(
    ...normalizedTargets.map((rel) => rel.split('/').length)
  )
  const matchedDirs = new Set(
    globby.sync(normalizedPatterns, {
      cwd: workspaceRootDir,
      onlyDirectories: true,
      expandDirectories: false,
      deep: maxDepth,
      followSymbolicLinks: false,
      ignore: ['**/node_modules/**', '**/.git/**', '**/.next/**'],
    })
  )

  return normalizedTargets.some((rel) => matchedDirs.has(rel))
}

export function findYarnWorkspaceRoot(startDir: string): string | null {
  const resolvedStartDir = path.resolve(startDir)

  // A directory with its own yarn.lock is an independent Yarn project root,
  // never a child workspace of an enclosing repository.
  if (fs.existsSync(path.join(resolvedStartDir, 'yarn.lock'))) {
    return null
  }

  let currentDir = path.dirname(resolvedStartDir)
  let ownedDir = resolvedStartDir
  let matchedRootPkgPath: string | null = null

  while (true) {
    const candidatePath = path.join(currentDir, 'package.json')
    const hasLockfile = fs.existsSync(path.join(currentDir, 'yarn.lock'))
    let matchedHere = false

    if (fs.existsSync(candidatePath)) {
      try {
        const candidatePkg = JSON.parse(fs.readFileSync(candidatePath, 'utf8'))
        const workspaces = candidatePkg?.workspaces
        const patterns = Array.isArray(workspaces)
          ? workspaces
          : workspaces &&
              typeof workspaces === 'object' &&
              Array.isArray(workspaces.packages)
            ? workspaces.packages
            : null
        if (patterns) {
          const targets =
            ownedDir === resolvedStartDir
              ? [resolvedStartDir]
              : [ownedDir, resolvedStartDir]
          if (matchesWorkspacePatterns(currentDir, targets, patterns)) {
            matchedHere = true
            matchedRootPkgPath = candidatePath
            ownedDir = currentDir
          }
        }
      } catch {
        // Ignore unreadable/malformed ancestor package.json files and keep walking up.
      }
    }

    // Stop at the nearest enclosing Yarn project boundary (yarn.lock):
    // Yarn only applies `resolutions` at the top-level project root (not at
    // intermediate nested workspace manifests).
    if (hasLockfile) {
      return matchedHere ? candidatePath : null
    }

    const parentDir = path.dirname(currentDir)
    if (parentDir === currentDir) {
      return matchedRootPkgPath
    }
    currentDir = parentDir
  }
}

export function writeOverridesField(
  packageJson: any,
  packageManager: PackageManager,
  overrides: Record<string, string>,
  projectDir: string = cwd
) {
  const entries = Object.entries(overrides)
  // Avoids writing an empty overrides field into package.json
  // which would be an unnecessary diff.
  if (entries.length === 0) {
    return
  }

  if (packageManager === 'npm') {
    if (!packageJson.overrides) {
      packageJson.overrides = {}
    }
    for (const [key, value] of entries) {
      packageJson.overrides[key] = value
    }
  } else if (packageManager === 'pnpm') {
    // pnpm v11 silently ignores `pnpm.overrides` in package.json. The
    // canonical location moved to `pnpm-workspace.yaml#overrides`.
    // See https://pnpm.io/settings and https://github.com/pnpm/pnpm/issues/11536.
    // When the version cannot be detected, assume the current (v11+) layout
    // since that's the surface where silently-dropped overrides hurt most.
    const pnpmMajorVersion = getPnpmMajorVersion()
    if (pnpmMajorVersion === null || pnpmMajorVersion >= 11) {
      writePnpmWorkspaceOverrides(overrides, packageJson.name, cwd)
      return
    }

    // pnpm supports pnpm.overrides and pnpm.resolutions
    if (packageJson.resolutions) {
      for (const [key, value] of entries) {
        packageJson.resolutions[key] = value
      }
    } else {
      if (!packageJson.pnpm) {
        packageJson.pnpm = {}
      }
      if (!packageJson.pnpm.overrides) {
        packageJson.pnpm.overrides = {}
      }
      for (const [key, value] of entries) {
        packageJson.pnpm.overrides[key] = value
      }
    }
  } else if (packageManager === 'yarn') {
    const workspaceRootPkgPath = findYarnWorkspaceRoot(projectDir)
    if (workspaceRootPkgPath) {
      // Yarn ignores `resolutions` in child workspaces (YN0057); write them to
      // the workspace root package.json instead.
      const rootPackageJson = JSON.parse(
        fs.readFileSync(workspaceRootPkgPath, 'utf8')
      )
      if (!rootPackageJson.resolutions) {
        rootPackageJson.resolutions = {}
      }
      for (const [key, value] of entries) {
        rootPackageJson.resolutions[key] = value
      }
      fs.writeFileSync(
        workspaceRootPkgPath,
        JSON.stringify(rootPackageJson, null, 2) + '\n'
      )
      return
    }

    if (!packageJson.resolutions) {
      packageJson.resolutions = {}
    }
    for (const [key, value] of entries) {
      packageJson.resolutions[key] = value
    }
  } else if (packageManager === 'bun') {
    // bun supports both overrides and resolutions
    // x-ref: https://bun.sh/docs/install/overrides
    if (packageJson.resolutions) {
      for (const [key, value] of entries) {
        packageJson.resolutions[key] = value
      }
    } else {
      // add overrides field if it's missing and add overrides
      if (!packageJson.overrides) {
        packageJson.overrides = {}
      }
      for (const [key, value] of entries) {
        packageJson.overrides[key] = value
      }
    }
  }
}

/**
 * Resolve the directory that owns `pnpm-workspace.yaml`.
 *
 * pnpm treats the directory containing `pnpm-workspace.yaml` as the workspace
 * root and only reads settings such as `overrides` from that single file. In a
 * monorepo the upgrade runs from an app package, so creating a new
 * `pnpm-workspace.yaml` next to that app's `package.json` would declare a
 * *nested* workspace root: the app would be cut off from the real root and stop
 * resolving `workspace:*` dependencies on its sibling packages.
 *
 * Walking up mirrors how pnpm itself locates the workspace root. When no
 * manifest exists anywhere above, the project is standalone and `cwd` is the
 * correct place to create one.
 */
function findPnpmWorkspaceRoot(fromDir: string): string {
  const workspaceManifest = findUp.sync('pnpm-workspace.yaml', { cwd: fromDir })
  return workspaceManifest ? path.dirname(workspaceManifest) : fromDir
}

export function writePnpmWorkspaceOverrides(
  overrides: Record<string, string>,
  appPackageName: unknown,
  projectDir: string
) {
  // Deferred require so `yaml` is only loaded when we hit the pnpm v11+
  // branch (i.e. not for npm/yarn/bun/pnpm-v10 upgrades). The package is CJS,
  // so a sync `require()` keeps this function synchronous.
  const { isMap, parseDocument } = require('yaml') as typeof import('yaml')

  const workspaceRoot = findPnpmWorkspaceRoot(projectDir)
  const filePath = path.join(workspaceRoot, 'pnpm-workspace.yaml')
  const isSharedWorkspaceRoot = workspaceRoot !== projectDir

  // A shared workspace root's overrides apply to every package in the
  // workspace, so an unqualified `@types/react` entry would force the upgraded
  // app's version onto unrelated siblings. pnpm can scope an override to a
  // single parent package with `<package>><dependency>`, which keeps the
  // upgrade contained to the app being upgraded.
  // x-ref: https://pnpm.io/settings/dependency-resolution#overrides
  let scope: string | null = null
  if (isSharedWorkspaceRoot) {
    if (typeof appPackageName === 'string' && appPackageName !== '') {
      scope = appPackageName
    } else {
      console.log(
        `${pc.yellow('⚠')} The package.json at "${projectDir}" has no "name", so the overrides below could not be scoped to it and will apply to every package in the workspace.`
      )
    }
  }

  // The Document API keeps comments and formatting in a file we don't own.
  const doc = parseDocument(
    fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : ''
  )
  if (doc.errors.length > 0) {
    throw doc.errors[0]
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(
      `Expected "${filePath}" to contain a YAML mapping, so the overrides could not be written.`
    )
  }

  if (!isMap(doc.get('overrides', true))) {
    doc.set('overrides', doc.createNode({}))
  }
  const changedKeys: string[] = []
  for (const [dependency, value] of Object.entries(overrides)) {
    const key = scope === null ? dependency : `${scope}>${dependency}`
    if (doc.getIn(['overrides', key]) !== value) {
      changedKeys.push(key)
      doc.setIn(['overrides', key], value)
    }
  }

  // Re-running the upgrade shouldn't touch the manifest.
  if (changedKeys.length === 0) {
    return
  }

  fs.writeFileSync(filePath, doc.toString())

  if (isSharedWorkspaceRoot) {
    console.log(
      `${pc.yellow('⚠')} pnpm only reads overrides from the workspace root, so ${changedKeys
        .map((key) => `"${key}"`)
        .join(
          ', '
        )} ${changedKeys.length === 1 ? 'was' : 'were'} written to "${filePath}".` +
        (scope === null
          ? ''
          : `\n  They are scoped to "${scope}" so the rest of the workspace is unaffected.`)
    )
  }
}

function warnDependenciesOutOfRange(
  appPackageJson: any,
  versionMapping: Record<string, { version: string; required: boolean }>
) {
  const allDirectDependencies = {
    ...appPackageJson.dependencies,
    ...appPackageJson.devDependencies,
  }

  const dependenciesOutOfRange = new Map<
    string,
    {
      [dependency: string]: {
        currentVersion: string
        expectedVersionRange: string
      }
    }
  >()

  const resolvedDependencyVersions = new Map<string, string>()
  for (const dependency of Object.keys(allDirectDependencies)) {
    let pkgJson

    // TODO: Asking package manager for the installed version is most robust e.g. `pnpm why ${dependency}`
    // require.resolve(`${dependency}/package.json`, { paths: [cwd] }) results in previously installed version being used in PNPM
    let pkgJsonFromNodeModules
    try {
      pkgJsonFromNodeModules = path.join(
        cwd,
        'node_modules',
        dependency,
        'package.json'
      )

      pkgJson = JSON.parse(fs.readFileSync(pkgJsonFromNodeModules, 'utf8'))
    } catch {
      console.warn(
        `${pc.yellow('⚠')} Could not find package.json for dependency "${dependency}" at "${pkgJsonFromNodeModules}". This may affect peer dependency checks.`
      )
      continue
    }

    resolvedDependencyVersions.set(dependency, pkgJson.version)

    if ('peerDependencies' in pkgJson) {
      const peerDeps = pkgJson.peerDependencies
      const peerDepsNames = Object.keys(peerDeps)
      const depsToCheck = Object.keys(versionMapping).filter(
        (versionMappingKey) => peerDepsNames.includes(versionMappingKey)
      )

      for (const depName of depsToCheck) {
        const expectedVersionRange = peerDeps[depName]
        const { version: currentVersion } = versionMapping[depName]
        if (
          !satisfiesVersionRange(currentVersion, expectedVersionRange, {
            includePrerelease: true,
          })
        ) {
          dependenciesOutOfRange.set(dependency, {
            ...dependenciesOutOfRange.get(dependency),
            [depName]: {
              currentVersion,
              expectedVersionRange,
            },
          })
        }
      }
    }
  }

  const size = dependenciesOutOfRange.size
  if (size > 0) {
    console.log(
      `${pc.yellow('⚠')} Found ${size} ${
        size === 1 ? 'dependency' : 'dependencies'
      } that seem incompatible with the upgraded package versions.\n` +
        'You may have to update these packages to their latest version or file an issue to ask for support of the upgraded libraries.'
    )
    dependenciesOutOfRange.forEach((deps, packageName) => {
      console.log(
        `${packageName} ${pc.gray(resolvedDependencyVersions.get(packageName))}`
      )
      Object.entries(deps).forEach(([depName, value], index, depsArray) => {
        const prefix = index === depsArray.length - 1 ? '  └── ' : '  ├── '
        console.log(
          `${prefix}${pc.yellow('✕ unmet peer')} ${depName}@"${value.expectedVersionRange}": found ${value.currentVersion}`
        )
      })
    })
  }
}

function getNpxCommand(pkgManager: PackageManager) {
  let command = 'npx --yes'
  if (pkgManager === 'pnpm') {
    command = 'pnpm --silent dlx'
  } else if (pkgManager === 'yarn') {
    try {
      execSync('yarn dlx --help', { stdio: 'ignore', cwd })
      command = 'yarn --quiet dlx'
    } catch {}
  } else if (pkgManager === 'bun') {
    command = 'bunx'
  }

  return command
}
