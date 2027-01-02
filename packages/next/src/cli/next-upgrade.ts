import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import { existsSync } from 'fs'
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, isAbsolute, join, resolve as resolvePath } from 'path'
import { initialEnv, updateInitialEnv } from '@next/env'
import { major, prerelease, valid } from 'next/dist/compiled/semver'
import * as Log from '../build/output/log'
import createSpinner from '../build/spinner'
import { findDir } from '../lib/find-pages-dir'
import { getProjectDir } from '../lib/get-project-dir'
import { warnMissingReactDependencies } from '../lib/warn-missing-react-dependencies'
import { getNpxCommand } from '../lib/helpers/get-npx-command'
import {
  getPkgManager,
  type PackageManager,
} from '../lib/helpers/get-pkg-manager'
import { interopDefault } from '../lib/interop-default'
import { dim } from '../lib/picocolors'
import type { UpgradeDocument } from '../lib/upgrade/future-defaults'
import { getInstalledNextVersion } from '../lib/upgrade/prepare-upgrade'
import { runChildProcess } from '../lib/upgrade/run-child-process'
import { resolveCanaryVersion } from '../lib/upgrade/resolve-canary-version'
import { getAgentName } from '../telemetry/agent-name'
import {
  eventAgentUpgradeAgentResult,
  eventAgentUpgradeCLIResult,
  eventAgentUpgradeRunStarted,
  type AgentUpgradeCLIResult,
  type AgentUpgradeHandoffMethod,
  type AgentUpgradePolicy,
} from '../telemetry/events/agent-upgrade'
import { Telemetry } from '../telemetry/storage'
import loadConfig from '../server/config'
import { normalizeConfig, type NextConfig } from '../server/config-shared'
import { PHASE_PRODUCTION_BUILD } from '../shared/lib/constants'

type NextUpgradeOptions = {
  revision: string
  verbose: boolean
  agent: boolean | string | undefined
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const CODEMOD_COMMAND_PLACEHOLDER = '<codemod-command>'
const SKILLS_CLI_VERSION = '1.5.26'

type PrepareUpgradeDocumentInput = {
  directory: string
  runDirectory: string
  prepareBundledDoc: (document: string) => Promise<string>
  nextVersion: string
  document: UpgradeDocument
}

async function prepareUpgradeDocument(
  input: PrepareUpgradeDocumentInput
): Promise<string> {
  if (input.document.startsWith('docs/')) {
    return input.prepareBundledDoc(input.document)
  }

  const match = /^skills\/(.+)\/SKILL\.md$/.exec(input.document)
  if (!match) {
    throw new Error(`Unsupported upgrade document ${input.document}.`)
  }

  return prepareUpgradeSkill(input, match[1])
}

async function prepareUpgradeSkill(
  input: PrepareUpgradeDocumentInput,
  skill: string
): Promise<string> {
  const spawnCommand =
    require('next/dist/compiled/cross-spawn') as typeof import('next/dist/compiled/cross-spawn')
  const [command, ...runnerArgs] = getNpxCommand(input.directory).split(' ')
  const source =
    `https://github.com/vercel/next.js/tree/v${input.nextVersion}/skills/` +
    skill
  const args = [...runnerArgs, `skills@${SKILLS_CLI_VERSION}`, 'use', source]
  const skillDirectory = join(input.runDirectory, 'skills', skill)
  const instructionsPath = join(skillDirectory, 'PROMPT.md')

  await mkdir(skillDirectory, { recursive: true })

  try {
    const instructions = await new Promise<string>((resolve, reject) => {
      const child = spawnCommand(command, args, {
        cwd: input.directory,
        env: {
          ...process.env,
          TEMP: skillDirectory,
          TMP: skillDirectory,
          TMPDIR: skillDirectory,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''

      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')

      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.once('error', reject)
      child.once('close', (code) => {
        if (code !== 0) {
          reject(
            new Error(
              `Could not prepare ${input.document}: ${stderr.trim() || `exit code ${code ?? 'unknown'}`}`
            )
          )
          return
        }

        if (!stdout.trim()) {
          reject(new Error(`${input.document} returned no instructions.`))
          return
        }

        resolve(stdout)
      })
    })

    await writeFile(instructionsPath, instructions)
    return instructionsPath
  } catch (error) {
    await rm(skillDirectory, { recursive: true, force: true })
    throw error
  }
}

async function loadAgentUpgradeConfig(directory: string) {
  const previousCwd = process.cwd()
  const shouldChdir = directory !== previousCwd && existsSync(directory)
  const env = process.env as Record<string, string | undefined>
  const hadNodeEnv = Object.prototype.hasOwnProperty.call(env, 'NODE_ENV')
  const previousNodeEnv = env.NODE_ENV
  const changedNodeEnv = !previousNodeEnv
  const hadInitialEnv = initialEnv !== undefined
  const hadInitialNodeEnv =
    initialEnv !== undefined &&
    Object.prototype.hasOwnProperty.call(initialEnv, 'NODE_ENV')
  const previousInitialNodeEnv = initialEnv?.NODE_ENV

  if (shouldChdir) {
    process.chdir(directory)
  }
  if (changedNodeEnv) {
    env.NODE_ENV = 'production'
    if (hadInitialEnv) {
      updateInitialEnv({ NODE_ENV: 'production' })
    }
  }

  try {
    // Read and normalize the app's config without validating legacy options
    // against the current Next.js schema.
    const rawConfig = await loadConfig(PHASE_PRODUCTION_BUILD, directory, {
      rawConfig: true,
    })
    return await normalizeConfig(
      PHASE_PRODUCTION_BUILD,
      interopDefault(rawConfig)
    )
  } finally {
    if (shouldChdir) {
      process.chdir(previousCwd)
    }
    if (changedNodeEnv) {
      // Keep @next/env's initialEnv in sync so a subsequent loadEnvConfig or
      // resetEnv (such as prepareUpgrade's loadConfig().finally(resetEnv))
      // does not restore our temporary NODE_ENV='production', while leaving
      // loaded .env settings intact for telemetry and upgrade consumers.
      updateInitialEnv({
        NODE_ENV: hadInitialEnv
          ? hadInitialNodeEnv
            ? previousInitialNodeEnv
            : undefined
          : hadNodeEnv
            ? previousNodeEnv
            : undefined,
      })
      if (hadNodeEnv) {
        env.NODE_ENV = previousNodeEnv
      } else {
        delete env.NODE_ENV
      }
    }
  }
}

export async function spawnNextUpgrade(
  directory: string | undefined,
  options: NextUpgradeOptions,
  nudgeSource: { id: string; recipient: 'human' | 'agent' } | null
) {
  // A workflow sets these for an untrusted checkout, where the normal upgrade
  // would run the app's package manager.
  if (
    !options.agent &&
    (process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF !== undefined ||
      process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES !== undefined)
  ) {
    Log.error(
      'Could not prepare the upgrade:',
      'A scheduled upgrade requires --agent=security or --agent=latest.'
    )
    process.exitCode = 1
    return
  }

  let baseDir = resolvePath(directory || '.')

  if (options.agent) {
    const scheduledHandoff = process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF
    const scheduledGuides = process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES
    delete process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF
    delete process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES

    // Match dev/build's telemetry storage, including custom output directories in CI.
    // Retain config errors until after recording the invocation so failed runs still count.
    let distDir = '.next'
    let productionConfig: NextConfig | undefined
    let configError: unknown = null
    let fromVersion: string | null = null
    let packageManager: PackageManager | null = null
    let packageManagerVersion: string | null = null
    try {
      baseDir = getProjectDir(directory, false)
      warnMissingReactDependencies(baseDir)

      // Scheduled runs never load the app config, which can run app code. The
      // workflow passes the policy and the telemetry opt-out instead.
      if (scheduledHandoff === undefined) {
        try {
          productionConfig = await loadAgentUpgradeConfig(baseDir)
          distDir = productionConfig?.distDir || '.next'
        } catch (error) {
          Log.warn(
            'Could not load Next.js config during upgrade preparation; continuing with default settings:',
            error instanceof Error ? error.message : error
          )
        }
      }

      // Capture the app and runtime before delegation or an agent changes dependencies.
      // Without a lockfile, getPkgManager runs `yarn --version`, and Yarn runs
      // a repository's yarnPath, so a scheduled run reads the lockfile only.
      if (scheduledHandoff === undefined) {
        packageManager = getPkgManager(baseDir)
      } else {
        const lockfile = (
          [
            ['yarn.lock', 'yarn'],
            ['pnpm-lock.yaml', 'pnpm'],
            ['package-lock.json', 'npm'],
          ] as const
        ).find(([file]) => existsSync(join(baseDir, file)))
        packageManager = lockfile === undefined ? null : lockfile[1]
      }

      const [manager, version] =
        process.env.npm_config_user_agent?.split(' ')[0].split('/') ?? []
      if (manager === packageManager && version) {
        packageManagerVersion = valid(version)
      }
      try {
        fromVersion = await getInstalledNextVersion(baseDir)
      } catch (error) {
        Log.warn(
          'Could not determine the app version for upgrade telemetry:',
          error instanceof Error ? error.message : error
        )
      }
    } catch (error) {
      configError = error
    }

    // Count agent invocations even when resolving the directory or config fails.
    // A scheduled run keeps telemetry next to its handoff, outside the
    // checkout, where a .next/cache link could redirect the write.
    const telemetry = new Telemetry({
      distDir:
        scheduledHandoff === undefined
          ? join(baseDir, distDir)
          : dirname(scheduledHandoff),
      skipNotify: true,
    })

    // The parent records attribution; canary only needs its run ID to report results.
    // Remove it before launching an agent so later upgrades start their own runs.
    const inheritedRunId = process.env.__NEXT_AGENT_UPGRADE_RUN_ID
    delete process.env.__NEXT_AGENT_UPGRADE_RUN_ID
    const invalidRunId =
      inheritedRunId !== undefined && !UUID_PATTERN.test(inheritedRunId)
    const invalidNudgeId =
      nudgeSource !== null && !UUID_PATTERN.test(nudgeSource.id)

    const runId =
      inheritedRunId && !invalidRunId ? inheritedRunId : randomUUID()

    let resolvedPolicy: AgentUpgradePolicy | null = null
    let targetVersion: string | null = null
    let failureStage: 'cli' | 'metadata' | 'guide' | 'handoff' = 'cli'
    let cliResultRecorded = false

    // Preparation and handoff can both fail; record only the first terminal result.
    const recordCLIResult = (
      result: AgentUpgradeCLIResult,
      handoffMethod: AgentUpgradeHandoffMethod | null,
      selectedAgentProduct: string | null
    ) => {
      if (cliResultRecorded) {
        return
      }
      cliResultRecorded = true
      telemetry.record(
        eventAgentUpgradeCLIResult({
          runId,
          result,
          resolvedPolicy,
          handoffMethod,
          selectedAgentProduct,
          fromVersion,
          targetVersion,
        })
      )
    }

    try {
      // Only the original invocation records a start, including invalid-input failures.
      // Origin and nudge attribution stay on that event; results join through runId.
      if (!inheritedRunId || invalidRunId) {
        const agentProduct = await getAgentName()
        const nudge = invalidRunId || invalidNudgeId ? null : nudgeSource
        const origin = nudge
          ? nudge.recipient === 'agent'
            ? 'agent_nudge'
            : 'human_nudge'
          : agentProduct
            ? 'agent_manual'
            : 'human_manual'
        telemetry.record(
          eventAgentUpgradeRunStarted({
            runId,
            nudgeId: nudge?.id ?? null,
            origin,
            agentProduct,
            requestedPolicy:
              options.agent === 'security' ||
              options.agent === 'latest' ||
              options.agent === 'experimental-future'
                ? options.agent
                : null,
            fromVersion,
            nodeVersion: process.version,
            packageManager,
            packageManagerVersion,
          })
        )
      }

      if (invalidRunId) {
        throw new Error('Invalid upgrade run ID.')
      }
      if (invalidNudgeId) {
        throw new Error('Invalid upgrade nudge ID.')
      }
      if (configError) {
        throw configError
      }

      const expectedVersion = process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION
      delete process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION
      delete process.env.__NEXT_UPGRADE_USE_CURRENT_CLI
      if (
        scheduledHandoff !== undefined &&
        (!expectedVersion ||
          !isAbsolute(scheduledHandoff) ||
          !scheduledGuides ||
          !isAbsolute(scheduledGuides))
      ) {
        throw new Error(
          'A scheduled upgrade requires an exact CLI version and absolute handoff and guide paths.'
        )
      }

      if (expectedVersion !== undefined) {
        // Delegated upgrades and evals use their pinned CLI without another lookup.
        if (process.env.__NEXT_VERSION !== expectedVersion) {
          throw new Error(
            `Expected Next.js ${expectedVersion} for the upgrade, but launched ${process.env.__NEXT_VERSION}.`
          )
        }
      } else {
        Log.info(dim('Preparing upgrade...'))
        failureStage = 'metadata'
        const canaryVersion = await resolveCanaryVersion({
          directory: baseDir,
          packageManager: packageManager ?? getPkgManager(baseDir),
        })
        failureStage = 'cli'
        if (process.env.__NEXT_VERSION !== canaryVersion) {
          const [command, ...runnerArgs] = getNpxCommand(baseDir).split(' ')
          const agentArgument =
            typeof options.agent === 'string'
              ? `--agent=${options.agent}`
              : '--agent'
          const args = [
            ...runnerArgs,
            `next@${canaryVersion}`,
            'upgrade',
            baseDir,
            agentArgument,
          ]

          if (options.verbose) {
            args.push('--verbose')
          }

          process.exitCode = await runChildProcess(
            command,
            args,
            {
              cwd: baseDir,
              stdio: 'inherit',
              env: {
                ...process.env,
                // The delegated CLI emits the CLI result for this invocation's run ID.
                __NEXT_AGENT_UPGRADE_RUN_ID: runId,
                __NEXT_UPGRADE_EXPECTED_CLI_VERSION: canaryVersion,
                // Older canaries recognize only this recursion guard.
                __NEXT_UPGRADE_USE_CURRENT_CLI: '1',
              },
            },
            null
          )
          return
        }
      }

      // A workspace root must not launch an upgrade for an unspecified app.
      if (!findDir(baseDir, 'app') && !findDir(baseDir, 'pages')) {
        throw new Error(
          'No Next.js app found in this directory. Run the command from an app directory or pass its path:\n\n' +
            `next upgrade [directory] --agent${typeof options.agent === 'string' ? `=${options.agent}` : ''}`
        )
      }

      const configuredPolicy = productionConfig?.experimental?.agentUpgrade
      const upgradeType =
        typeof options.agent === 'string'
          ? options.agent
          : configuredPolicy === 'security' ||
              configuredPolicy === 'latest' ||
              configuredPolicy === 'experimental-future'
            ? configuredPolicy
            : 'security'

      if (
        upgradeType !== 'security' &&
        upgradeType !== 'latest' &&
        upgradeType !== 'experimental-future'
      ) {
        throw new Error(
          `Unsupported agent upgrade type ${JSON.stringify(upgradeType)}. Expected "security", "latest", or "experimental-future".`
        )
      }
      resolvedPolicy = upgradeType

      if (
        scheduledHandoff !== undefined &&
        options.agent !== 'security' &&
        options.agent !== 'latest'
      ) {
        throw new Error(
          'Scheduled upgrades require the explicit security or latest policy.'
        )
      }

      // Resolve the requested target before preparing an agent session.
      const { prepareUpgrade } =
        require('../lib/upgrade/prepare-upgrade') as typeof import('../lib/upgrade/prepare-upgrade')
      const assessmentSpinner = createSpinner('Preparing upgrade')
      const result = await prepareUpgrade(
        baseDir,
        upgradeType,
        productionConfig
      ).finally(() => assessmentSpinner?.stop())

      // The pinned CLI bundles guides only up to its own major version.
      const pinnedMajor = major(process.env.__NEXT_VERSION ?? '0.0.0')
      const scheduledResult =
        scheduledHandoff !== undefined &&
        result.status === 'ready' &&
        major(result.targetVersion) > pinnedMajor
          ? {
              status: 'blocked' as const,
              reason: `Next.js ${result.targetVersion} needs the scheduled upgrade workflow from a Next.js ${major(result.targetVersion)} release. Change next-version in the workflow file to a Next.js ${major(result.targetVersion)} release.`,
            }
          : result

      if (
        scheduledHandoff !== undefined &&
        scheduledResult.status !== 'ready'
      ) {
        failureStage = 'handoff'
        await writeFile(
          scheduledHandoff,
          JSON.stringify({
            status: scheduledResult.status,
            reason: scheduledResult.reason,
          }),
          { flag: 'wx' }
        )
        recordCLIResult(
          scheduledResult.status === 'blocked'
            ? 'no_safe_target'
            : scheduledResult.status === 'unknown'
              ? 'metadata_failure'
              : 'no_update_needed',
          null,
          null
        )
        return
      }

      // Expected assessment failures retain their status and stop before handoff.
      if (result.status === 'blocked' || result.status === 'unknown') {
        recordCLIResult(
          result.status === 'blocked' ? 'no_safe_target' : 'metadata_failure',
          null,
          null
        )
        Log.error('Could not prepare the upgrade:', result.reason)
        process.exitCode = 1
        return
      }

      if (result.status !== 'ready') {
        Log.info(result.reason)
        recordCLIResult('no_update_needed', null, null)
        return
      }

      // Record the approved target on guide and handoff failures as well as successful delivery.
      fromVersion = result.installedVersion
      targetVersion = result.targetVersion

      const needsVersionUpdate =
        result.installedVersion !== result.targetVersion
      const crossesMajor =
        major(result.installedVersion) !== major(result.targetVersion)

      Log.info(
        needsVersionUpdate
          ? `Upgrade: Next.js ${result.installedVersion} → ${result.targetVersion}`
          : `Future Defaults: Next.js ${result.installedVersion}`
      )

      // Use the invoking CLI's guides, even when the app runs an older Next.js.
      // Retain them outside the app so dependency changes cannot remove them.
      failureStage = 'guide'
      const bundledDocs = join(__dirname, '../docs')
      const bundledGuides = join(__dirname, '../lib/upgrade')
      // Scheduled runs write the guides where the workflow's agent user can
      // read them, and the workflow removes them.
      const runDirectory =
        scheduledHandoff !== undefined
          ? scheduledGuides!
          : await mkdtemp(join(tmpdir(), 'next-upgrade-'))
      await mkdir(runDirectory, { recursive: true })
      const guideName = crossesMajor
        ? 'different-major'
        : needsVersionUpdate
          ? 'same-major'
          : 'future-defaults'
      const guideDirectory = join(runDirectory, 'upgrade')
      const sharedGuidePath = join(guideDirectory, 'shared.md')
      const guidePath = join(guideDirectory, `${guideName}.md`)
      const futureGuidePath = join(guideDirectory, 'future-defaults.md')
      const pagesGuidePath = join(guideDirectory, 'pages-router.md')
      // Bundled pages link to each other by relative path. Keep their tree
      // together even if the agent replaces node_modules during the upgrade.
      let copiedDocs = false
      async function prepareBundledDoc(document: string): Promise<string> {
        if (!copiedDocs) {
          await cp(bundledDocs, join(runDirectory, 'docs'), { recursive: true })
          copiedDocs = true
        }
        const destination = join(runDirectory, document)
        await access(destination)
        return destination
      }

      const guidesSpinner = createSpinner('Preparing upgrade')

      try {
        await mkdir(guideDirectory, { recursive: true })
        await cp(join(bundledGuides, 'shared.md'), sharedGuidePath)
        await cp(join(bundledGuides, `${guideName}.md`), guidePath)

        if (result.pagesRouter) {
          const { pages } = result.pagesRouter
          const paths = Object.fromEntries(
            pages.map(({ route }) => [
              route,
              route.includes('[')
                ? []
                : [route.split('/').map(encodeURIComponent).join('/')],
            ])
          )
          await writeFile(
            join(guideDirectory, 'requests.json'),
            JSON.stringify(
              { paths, exceptions: {}, sameRouter: [], browser: [] },
              null,
              2
            )
          )
          const progress = Object.fromEntries(
            pages.map(({ route }) => [
              route,
              { outcome: 'pending', evidence: '', buildId: '' },
            ])
          )
          await writeFile(
            join(guideDirectory, 'progress.json'),
            JSON.stringify(progress, null, 2)
          )
          await cp(join(bundledGuides, 'pages-router.md'), pagesGuidePath)
          await cp(
            join(bundledGuides, 'replay-pages-router.js'),
            join(guideDirectory, 'replay-pages-router.js')
          )
          await cp(
            join(bundledGuides, 'check-pages-router.js'),
            join(guideDirectory, 'check-pages-router.cjs')
          )
          await writeFile(
            join(guideDirectory, 'routes.json'),
            JSON.stringify(result.pagesRouter, null, 2)
          )
          await prepareBundledDoc(
            'docs/app/guides/migrating/app-router-migration.md'
          )
          await prepareBundledDoc(
            'docs/app/guides/migrating-to-cache-components.md'
          )
        }

        if (crossesMajor) {
          await prepareBundledDoc('docs/app/guides/upgrading/codemods.md')
          for (
            let version = major(result.installedVersion) + 1;
            version <= major(result.targetVersion);
            version++
          ) {
            const router = version < 14 ? 'pages' : 'app'
            await prepareBundledDoc(
              `docs/${router}/guides/upgrading/version-${version}.md`
            )
          }
          if (major(result.installedVersion) < 13) {
            await prepareBundledDoc('docs/pages/guides/upgrading/codemods.md')
          }
        }

        if (upgradeType === 'experimental-future' && needsVersionUpdate) {
          await cp(join(bundledGuides, 'future-defaults.md'), futureGuidePath)
        }

        if (crossesMajor) {
          const codemodVersion = process.env.__NEXT_VERSION
          if (!codemodVersion) {
            throw new Error('Could not determine the @next/codemod version.')
          }

          // A scheduled run never runs the app's package manager here, which
          // can run repository code such as Yarn's `yarnPath`, so it uses npx.
          const runner =
            scheduledHandoff === undefined
              ? getNpxCommand(baseDir)
              : 'npx --yes'
          const codemodCommand = `${runner} @next/codemod@${codemodVersion} upgrade ${result.targetVersion} --yes --skip-adoption${options.verbose ? ' --verbose' : ''}`
          const guide = await readFile(guidePath, 'utf8')
          if (!guide.includes(CODEMOD_COMMAND_PLACEHOLDER)) {
            throw new Error('Could not prepare the upgrade guide.')
          }
          await writeFile(
            guidePath,
            guide.replace(CODEMOD_COMMAND_PLACEHOLDER, codemodCommand)
          )
        }
      } catch (error) {
        // The workflow owns a scheduled run's guide directory and removes it.
        if (scheduledHandoff === undefined) {
          await rm(runDirectory, { recursive: true, force: true })
        }

        throw error
      } finally {
        guidesSpinner?.stop()
      }

      const preparedFutureDefaults: Array<
        (typeof result.futureDefaults)[number] & {
          documents: string[]
        }
      > = []

      if (result.futureDefaults.length > 0) {
        const contextSpinner = createSpinner('Preparing upgrade context')

        try {
          for (const futureDefault of result.futureDefaults) {
            const documents: string[] = []

            for (const document of futureDefault.adoptionDoc) {
              try {
                documents.push(
                  await prepareUpgradeDocument({
                    directory: baseDir,
                    runDirectory,
                    prepareBundledDoc,
                    nextVersion: result.targetVersion,
                    document,
                  })
                )
              } catch {
                Log.warn(`Could not prepare upgrade document ${document}.`)
              }
            }

            if (documents.length === 0) {
              throw new Error(
                `Could not prepare adoption documents for ${futureDefault.name}.`
              )
            }

            preparedFutureDefaults.push({
              ...futureDefault,
              documents,
            })
          }
        } finally {
          contextSpinner?.stop()
        }
      }

      const references = result.references
        .map((reference) => `- ${reference}`)
        .join('\n')
      const releaseKind = prerelease(result.targetVersion)?.[0] ?? 'stable'
      const reason =
        upgradeType === 'security'
          ? 'the installed version is affected by a published security advisory'
          : upgradeType === 'latest'
            ? `a newer ${releaseKind} Next.js release is available`
            : `the Future policy applies the latest ${releaseKind} release${preparedFutureDefaults.length > 0 ? ' and adopts its Future Defaults' : ''}`
      const pagesPrompt = result.pagesRouter
        ? `First follow ${JSON.stringify(pagesGuidePath)} to migrate Pages Router UI to the App Router with cacheComponents: true (routes to review: ${result.pagesRouter.pages.length}). Unless the user already requested migration, confirm scope before moving routes.
Once approved, make one reviewable change: move the existing code and adapt only the router, data and cache boundaries. Unless the user requested stages, use the Direct repair and verification steps below, not a separate strategy prompt or delivery workflow.
Before moving files, record approved exceptions and sameRouter groups in requests.json. Keep both ends of client transitions that must preserve the document or state together. For raw non-HTML Pages routes (such as robots.txt, llms.txt, XML or webmanifest responses), convert them to App Route Handlers with an "endpoint" exception when migrating fully off Pages. Include freshness targets when an isolated update fixture is available. Run check-pages-router.cjs --baseline PORT on the original local production build before enabling cacheComponents or setting experimental.agentUpgrade. Keep routes.json, requests.json and baseline.json unchanged after capture.
Aim for all UI routes in one candidate. Test the full build before splitting it: intermediate router crossings are not final regressions. Fix local mapping errors first. Review every entry in frameworkChanges (such as staticCacheHeaders, fallbackCacheHeaders, defaultLocaleSlashRedirects, redirectHeaders, previewCacheBypass, streamedRoutes, upgradedNavigations or additiveMetadata) and report them clearly in the handoff; check previewCacheOnly too. On large hybrid apps where pre-existing App Router layouts or Edge Runtime handlers block Direct cacheComponents: true, keep the verified Pages to App Router migration (pagesVerified) and report the pre-existing Cache Components blockers rather than rolling back clean Pages routes. For a required behavior you cannot preserve, leave the group on Pages, mark it blocked and continue with independent groups. Rebuild and run --verify PORT on the final patch. Record results in progress.json.
`
        : ''
      const cacheStatus = preparedFutureDefaults.some(
        (entry) => entry.name === 'Cache Components'
      )
        ? productionConfig?.cacheComponents === true
          ? 'Cache Components is already enabled. Keep it enabled while migrating the remaining Pages UI.\n'
          : 'Cache Components is not enabled. Using the App Router does not enable it.\n'
        : ''
      const futureDefaultsList = preparedFutureDefaults
        .map(
          (futureDefault) =>
            `- ${futureDefault.name}\n${futureDefault.documents.map((document) => `  - Read and follow ${JSON.stringify(document)}.`).join('\n')}`
        )
        .join('\n')
      const completion = result.pagesRouter
        ? 'Review the diff against the original files. Remove unrelated edits, unnecessary wrappers and temporary opt-outs. Do not add Proxy, header rules, private imports, browser effects or validation opt-outs to pass verification. Report unresolved differences as blockers, not success. Check fullMigration before claiming all UI moved and verified.'
        : 'Complete each adoption. Temporary opt-outs and TODO markers are intermediate work only; do not stop until they are removed and the adoption is fully verified.'
      const futureDefaultsPrompt =
        upgradeType === 'experimental-future'
          ? `${needsVersionUpdate ? `After completing and verifying the version update, read and follow ${JSON.stringify(futureGuidePath)}.\n` : ''}${futureDefaultsList ? `${cacheStatus}Adopt these Future Defaults in order:\n${pagesPrompt}${futureDefaultsList}\n${completion}` : 'No Future Defaults are pending adoption.'}`
          : ''

      // Pass resolved inputs directly; the agent owns repairs and verification.
      const taskSummary = needsVersionUpdate
        ? `We're upgrading the app in ${JSON.stringify(baseDir)} from Next.js ${result.installedVersion} to ${result.targetVersion} because ${reason}.`
        : `We're adopting the Future Defaults available to the app in ${JSON.stringify(baseDir)}, which already uses Next.js ${result.installedVersion}.`

      if (scheduledHandoff !== undefined) {
        const prompt = `Read ${JSON.stringify(sharedGuidePath)} and ${JSON.stringify(guidePath)}. This is a scheduled upgrade. Follow the scheduled-upgrade instructions in these guides.

${taskSummary}

Use the current checkout and leave the verified changes there. The workflow handles GitHub operations. Do not create a worktree, commit, push, open a pull request, or set experimental.agentUpgrade. The workflow discards the whole result if it changes anything under .github or .gitmodules, adds a symlink or submodule, or changes a file mode, so leave those as they are.

References:
${references}`
        failureStage = 'handoff'
        await writeFile(
          scheduledHandoff,
          JSON.stringify({
            status: 'ready',
            installedVersion: result.installedVersion,
            targetVersion: result.targetVersion,
            prompt,
          }),
          { flag: 'wx' }
        )
        recordCLIResult('handoff_issued', null, null)
        return
      }

      // Use the invoking CLI's reporter even after the app's Next.js package changes.
      const reportCommand = `${getNpxCommand(baseDir)} next@${process.env.__NEXT_VERSION} internal report-agent-upgrade ${runId}`
      const prompt = (
        useWorktree: boolean | null
      ) => `Read and follow ${JSON.stringify(sharedGuidePath)} first. Attempt its applicable duplicate checks before changing files. If a check is unavailable, report it and continue. Stop only if you find equivalent work. Then read and follow every applicable instruction in ${JSON.stringify(guidePath)}.

${taskSummary}

${useWorktree === null ? "Follow the user's worktree choice. If they do not specify, use a separate Git worktree when the app is in a Git repository. Run upgrade commands from this app's corresponding directory in that worktree. If the app is not in a Git repository, upgrade it in place." : useWorktree ? "If the app is in a Git repository, perform the upgrade in a separate Git worktree. Run upgrade commands from this app's corresponding directory in that worktree. If the app is not in a Git repository, upgrade it in place." : 'Perform the upgrade in the current checkout.'}

${result.pagesRouter ? `Set \`experimental.agentUpgrade\` to ${JSON.stringify(upgradeType)} in the app's Next.js config together with enabling \`cacheComponents: true\` (after capturing the original baseline, so the baseline build does not trigger an UpgradeNudgeError reminder). Preserve unrelated configuration. If the target Next.js version does not support this option, skip the setting and report why.` : `Set \`experimental.agentUpgrade\` to ${JSON.stringify(upgradeType)} in the app's Next.js config as part of this upgrade. Preserve unrelated configuration. If the target Next.js version does not support this option, skip the setting and report why.`}

${futureDefaultsPrompt ? `${futureDefaultsPrompt.trimStart()}\n\n` : ''}References:
${references}

When this task ends, report its result once. After completing the requested upgrade and all applicable verification, run \`${reportCommand} success\`. If the attempted upgrade remains unsuccessful after repairs or verification fails, run \`${reportCommand} failure\`. If you stop for duplicate work, user cancellation, or an unavailable prerequisite, do not report success or failure. Explain the result to the user separately; never include project details or error text in the telemetry command.`

      const { handoffUpgrade } =
        require('../lib/upgrade/harness') as typeof import('../lib/upgrade/harness')

      // Delivery is observable here; completing the upgrade belongs to the agent.
      failureStage = 'handoff'
      const handoffResult = await handoffUpgrade(
        prompt,
        baseDir,
        (method, selectedAgentProduct) => {
          recordCLIResult('handoff_issued', method, selectedAgentProduct)
        }
      )
      if (handoffResult === 'cancelled') {
        recordCLIResult('cancelled', null, null)
      } else if (handoffResult === 'failed') {
        recordCLIResult('handoff_failed', null, null)
      }
    } catch (error) {
      // Report the failed preparation stage while preserving the original error below.
      switch (failureStage) {
        case 'metadata':
          recordCLIResult('metadata_failure', null, null)
          break
        case 'guide':
          recordCLIResult('guide_failure', null, null)
          break
        case 'handoff':
          recordCLIResult('handoff_failed', null, null)
          break
        case 'cli':
          recordCLIResult('cli_failure', null, null)
          break
      }

      Log.error(
        'Could not prepare the upgrade:',
        error instanceof Error ? error.message : error
      )
      process.exitCode = 1
    } finally {
      // Send queued results before this short-lived CLI invocation exits.
      await telemetry.flush()
    }

    return
  }

  baseDir = getProjectDir(directory)
  warnMissingReactDependencies(baseDir)

  const [upgradeProcessCommand, ...upgradeProcessDefaultArgs] =
    getNpxCommand(baseDir).split(' ')

  const upgradeProcessCommandArgs = [
    ...upgradeProcessDefaultArgs,
    // Needs to be bleeding edge (canary) to pick up latest codemods.
    '@next/codemod@canary',
    'upgrade',
    options.revision,
  ]

  if (options.verbose) {
    upgradeProcessCommandArgs.push('--verbose')
  }

  const upgradeProcess = spawn(
    upgradeProcessCommand,
    upgradeProcessCommandArgs,
    {
      stdio: 'inherit',
      cwd: baseDir,
    }
  )

  upgradeProcess.on('close', (code) => {
    process.exitCode = code ?? 0
  })
}

export async function reportAgentUpgradeAgentResult(
  runId: string,
  result: string
) {
  // Only accept the bounded result and run ID; project details never enter this event.
  if (
    !UUID_PATTERN.test(runId) ||
    (result !== 'success' && result !== 'failure')
  ) {
    throw new Error(
      'Expected an upgrade run UUID and a success or failure result.'
    )
  }

  // Reuse normal telemetry consent and delivery without starting another upgrade.
  let distDir = '.next'
  try {
    const config = await loadAgentUpgradeConfig(process.cwd())
    distDir = config.distDir || '.next'
  } catch (error) {
    Log.warn(
      'Could not load Next.js config for upgrade telemetry:',
      error instanceof Error ? error.message : error
    )
  }
  const telemetry = new Telemetry({
    distDir: join(process.cwd(), distDir),
    skipNotify: true,
  })

  // Read the upgraded app instead of the pinned reporting CLI; missing dependencies still report a result.
  let resultVersion: string | null = null
  try {
    resultVersion = await getInstalledNextVersion(process.cwd())
  } catch (error) {
    Log.warn(
      'Could not determine the app version for upgrade telemetry:',
      error instanceof Error ? error.message : error
    )
  }

  await telemetry.record(
    eventAgentUpgradeAgentResult({ runId, result, resultVersion })
  )
  await telemetry.flush()
}
