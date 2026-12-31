#!/usr/bin/env node

import '../server/require-hook'

import { existsSync } from 'fs'
import os from 'os'
import path from 'path'
import {
  Argument,
  Command,
  InvalidArgumentError,
  Option,
} from 'next/dist/compiled/commander'

import { info, warn } from '../build/output/log'
import semver from 'next/dist/compiled/semver'
import { bold, cyan, italic } from '../lib/picocolors'
import { formatCliHelpOutput } from '../lib/format-cli-help-output'
import { NON_STANDARD_NODE_ENV } from '../lib/constants'
import {
  getParsedDebugAddress,
  parseValidPositiveInteger,
  type DebugAddress,
} from '../server/lib/utils'
import type { NextTestOptions } from '../cli/next-test.js'
import { SUPPORTED_TEST_RUNNERS_LIST } from '../shared/lib/constants'
import type { NextTelemetryOptions } from '../cli/next-telemetry.js'
import type { NextStartOptions } from '../cli/next-start.js'
import type { NextInfoOptions } from '../cli/next-info.js'
import type { NextDevOptions } from '../cli/next-dev.js'
import type {
  NextAnalyzeOptions,
  NextAnalyzeExportOptions,
} from '../cli/next-analyze.js'
import type { NextBuildOptions } from '../cli/next-build.js'
import type { NextTypegenOptions } from '../cli/next-typegen.js'
import type { NextCheckOptions } from '../cli/next-check.js'
import type { NextPostBuildOptions } from '../cli/next-post-build.js'
import { ensureProfilesDir } from '../lib/profiles-dir'
import type {
  GetRequestInsightOptions,
  ListRequestInsightsOptions,
} from '../cli/next-request-insights.js'
import { captureOriginalEnv } from '../lib/upgrade/original-env'

// Before anything below changes process.env, so agent upgrades can hand the
// coding agent the user's environment.
captureOriginalEnv()

/**
 * Create `.next-profiles` (with its `.gitignore`) when profiling/tracing is
 * enabled — whether via the CLI flags or the env vars directly — so the
 * gitignore logic lives in one place. Also points CPU profiles at the directory.
 * Skipped for tracing when `NEXT_TURBOPACK_TRACING_PATH` redirects the output.
 */
function setupProfilesDir(dir: string): void {
  const cpuProf = !!process.env.NEXT_CPU_PROF
  const turbopackTrace =
    !!process.env.NEXT_TURBOPACK_TRACING &&
    !process.env.NEXT_TURBOPACK_TRACING_PATH
  if (!cpuProf && !turbopackTrace) {
    return
  }
  const profilesDir = ensureProfilesDir(dir)
  if (cpuProf) {
    process.env.NEXT_CPU_PROF_DIR = profilesDir
  }
}

if (process.env.NEXT_RSPACK) {
  // silent rspack's schema check
  process.env.RSPACK_CONFIG_VALIDATE = 'loose-silent'
}

if (
  !semver.satisfies(
    process.versions.node,
    process.env.__NEXT_REQUIRED_NODE_VERSION_RANGE!,
    { includePrerelease: true }
  )
) {
  console.error(
    `You are using Node.js ${process.versions.node}. For Next.js, Node.js version "${process.env.__NEXT_REQUIRED_NODE_VERSION_RANGE}" is required.`
  )
  process.exit(1)
}

process.env.NEXT_PRIVATE_START_TIME = Date.now().toString()

class NextRootCommand extends Command {
  createCommand(name: string) {
    const command = new Command(name)

    command.hook('preAction', (event, actionCommand) => {
      const commandName = event.name()
      const defaultEnv =
        commandName === 'dev' ||
        // It reads the development config and checks a dev server.
        commandName === 'experimental-check' ||
        commandName === 'experimental-request-insights' ||
        (commandName === 'internal' &&
          actionCommand.name() === 'browser-warnings')
          ? 'development'
          : 'production'
      const standardEnv = ['production', 'development', 'test']
      // `next build` reruns itself as a child to show the upgrade menu. The
      // parent already warned, and it sets NODE_ENV for --debug-prerender.
      const isUpgradeBuildChild =
        process.env.NEXT_PRIVATE_UPGRADE_BUILD_CHILD === '1'

      if (process.env.NODE_ENV && !isUpgradeBuildChild) {
        const isNotStandard = !standardEnv.includes(process.env.NODE_ENV)
        const shouldWarnCommands =
          process.env.NODE_ENV === 'development'
            ? ['start', 'build']
            : process.env.NODE_ENV === 'production'
              ? ['dev']
              : []

        if (isNotStandard || shouldWarnCommands.includes(commandName)) {
          warn(NON_STANDARD_NODE_ENV)
        }
      }

      // The upgrade harness may run both dev and production checks. Preserve
      // its caller's environment instead of forcing all child commands into
      // production mode merely because they were launched through this CLI.
      if (commandName !== 'upgrade' || !event.getOptionValue('agent')) {
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        ;(process.env as any).NODE_ENV = process.env.NODE_ENV || defaultEnv
        process.env.NEXT_RUNTIME = 'nodejs'
      }

      if (
        !isUpgradeBuildChild &&
        process.platform === 'darwin' &&
        process.arch === 'x64' &&
        os.cpus().some((cpu) => cpu.model.includes('Apple'))
      ) {
        warn(
          'You are running Next.js on an Apple Silicon Mac with Rosetta 2 ' +
            'translation, which may cause degraded performance. You may have ' +
            'accidentally installed an x86-64 version of Node.js.'
        )
      }

      if (
        commandName !== 'dev' &&
        commandName !== 'start' &&
        event.getOptionValue('inspect') === true
      ) {
        console.error(
          `\`--inspect\` flag is deprecated. Use env variable NODE_OPTIONS instead: NODE_OPTIONS='--inspect' next ${commandName}`
        )
        process.exit(1)
      }
    })

    return command
  }
}

function parseValidInspectAddress(value: string): DebugAddress {
  const address = getParsedDebugAddress(value)

  if (Number.isNaN(address.port)) {
    throw new InvalidArgumentError(
      'The given value is not a valid inspect address. ' +
        'Did you mean to pass an app path?\n' +
        `Try switching the order of the arguments or set the default address explicitly e.g.\n` +
        `next dev ${value} --inspect\n` +
        `next dev --inspect= ${value}`
    )
  }

  return address
}

const program = new NextRootCommand()

// Commander needs positional options on both ancestors (program and analyze)
// to keep identically named capture/export flags local after the subcommand.
// Leave option parsing for the rest of the CLI unchanged.
program.enablePositionalOptions(
  process.argv[2] === 'analyze' || process.argv[2] === 'experimental-analyze'
)

program
  .name('next')
  .description(
    'The Next.js CLI allows you to develop, build, start your application, and more.'
  )
  .configureHelp({
    formatHelp: (cmd, helper) => formatCliHelpOutput(cmd, helper),
    subcommandTerm: (cmd) => `${cmd.name()} ${cmd.usage()}`,
  })
  .helpCommand(false)
  .helpOption('-h, --help', 'Displays this message.')
  .version(
    `Next.js v${process.env.__NEXT_VERSION}`,
    '-v, --version',
    'Outputs the Next.js version.'
  )

program
  .command('build')
  .description(
    'Creates an optimized production build of your application. The output displays information about each route.'
  )
  .argument(
    '[directory]',
    `A directory on which to build the application. ${italic(
      'If no directory is provided, the current directory will be used.'
    )}`
  )
  .option('--analyze', 'Analyze bundle output. Only compatible with Turbopack.')
  .addOption(new Option('--experimental-analyze').hideHelp())
  .addOption(new Option('--no-lint').hideHelp())
  .on('option:no-lint', () => {
    program.error(
      'error: The --no-lint option has been removed in Next.js 16. next build no longer runs linting.\n' +
        'Remove --no-lint from your build command and run ESLint or Biome directly if needed.\n' +
        'Read more: https://nextjs.org/docs/app/guides/upgrading/version-16#next-lint-command'
    )
  })
  .option('-d, --debug', 'Enables a more verbose build output.')
  .option(
    '--debug-prerender',
    'Enables debug mode for prerendering. Not for production use!'
  )
  .option('--no-mangling', 'Disables mangling.')
  .option('--profile', 'Enables production profiling for React.')
  .option('--experimental-app-only', 'Builds only App Router routes.')
  .option('--turbo', 'Builds using Turbopack.')
  .option('--turbopack', 'Builds using Turbopack.')
  .option('--webpack', 'Builds using the bundled webpack.')
  .option('--custom-webpack', 'Builds using your project-installed webpack.')
  .addOption(
    new Option(
      '--experimental-build-mode [mode]',
      'Uses an experimental build mode.'
    )
      .choices(['compile', 'generate', 'generate-env'])
      .default('default')
  )
  .option(
    '--experimental-debug-memory-usage',
    'Enables memory profiling features to debug memory consumption.'
  )
  .option(
    '--experimental-upload-trace, <traceUrl>',
    'Reports a subset of the debugging trace to a remote HTTP URL. Includes sensitive data.'
  )
  .option(
    '--experimental-next-config-strip-types',
    'Use Node.js native TypeScript resolution for next.config.(ts|mts)'
  )
  .option(
    '--debug-build-paths <patterns>',
    'Comma-separated glob patterns or explicit paths for selective builds. Use "!" prefix to exclude. Examples: "app/*", "app/page.tsx", "app/**/page.tsx", "app/**,!app/[slug]/**"'
  )
  .option(
    '--experimental-cpu-prof',
    'Enable CPU profiling. Profile is saved to .next-profiles/ on exit.'
  )
  .addOption(
    new Option(
      '--internal-trace [level]',
      'Enable Turbopack tracing. "all" (default) enables turbo-tasks level tracing, "overview" enables overview tracing.'
    )
      .choices(['all', 'overview'])
      .preset('all')
  )
  .action((directory: string, options: NextBuildOptions) => {
    if (options.debugPrerender) {
      // @ts-expect-error not readonly
      process.env.NODE_ENV = 'development'
    }
    if (options.experimentalNextConfigStripTypes) {
      process.env.__NEXT_NODE_NATIVE_TS_LOADER_ENABLED = 'true'
    }
    if (options.customWebpack || process.env.NEXT_PRIVATE_LOCAL_WEBPACK) {
      process.env.NEXT_PRIVATE_LOCAL_WEBPACK = path.resolve(directory || '.')
    }
    if (options.experimentalCpuProf) {
      process.env.NEXT_CPU_PROF = '1'
      process.env.__NEXT_PRIVATE_CPU_PROFILE = 'build-main'
    }
    if (options.internalTrace) {
      process.env.NEXT_TURBOPACK_TRACING =
        options.internalTrace === 'all'
          ? 'turbo-tasks'
          : String(options.internalTrace)
    }
    setupProfilesDir(directory || process.cwd())

    // ensure process exits after build completes so open handles/connections
    // don't cause process to hang
    return import('../cli/next-build.js').then((mod) =>
      mod.nextBuild(options, directory).then(async () => {
        // Save CPU profile before exiting if enabled
        if (options.experimentalCpuProf) {
          await mod.saveCpuProfile()
        }
        process.exit(0)
      })
    )
  })
  .usage('[directory] [options]')

const analyzeCommand = program
  .command('analyze')
  .alias('experimental-analyze')
  .enablePositionalOptions()
  .version(program.version()!, '-v, --version', 'Outputs the Next.js version.')
  .description(
    'Analyze production bundle output with an interactive web ui. Does not produce an application build. Only compatible with Turbopack.'
  )
  .argument(
    '[directory]',
    `A directory on which to analyze the application. ${italic(
      'If no directory is provided, the current directory will be used.'
    )}`
  )
  .option('--no-mangling', 'Disables mangling.')
  .option('--profile', 'Enables production profiling for React.')
  .option('--experimental-app-only', 'Analyzes only App Router routes.')
  .option(
    '--snapshot <name>',
    'Save a named snapshot, replacing an existing capture with that name.'
  )
  .option(
    '-o, --output',
    'Only write analysis files to disk. Does not start the server.'
  )
  .addOption(
    new Option(
      '--port <port>',
      'Specify a port number to serve the analyzer on.'
    )
      .implies({ serve: true })
      .argParser(parseValidPositiveInteger)
      .default(4000)
      .env('PORT')
  )
  .action((directory: string, options: NextAnalyzeOptions) => {
    const { nextAnalyze } =
      require('../cli/next-analyze.js') as typeof import('../cli/next-analyze.js')
    return nextAnalyze(options, directory)
      .then(() => {
        if (options.output) {
          // The Next.js process is held open by something on the event loop. Exit manually like the `build` command does.
          // TODO: Fix the underlying issue so this is not necessary.
          process.exit(0)
        }
      })
      .catch((error) => {
        console.error(error)
        process.exit(1)
      })
  })

analyzeCommand
  .command('export')
  .version(program.version()!, '-v, --version', 'Outputs the Next.js version.')
  .description(
    'Stream a saved analyzer graph as JSON Lines without building or serving.'
  )
  .argument(
    '[directory]',
    `The application directory containing the saved analysis. ${italic(
      'If no directory is provided, the current directory will be used.'
    )}`
  )
  .option(
    '--snapshot <name>',
    'Select a saved snapshot by name (defaults to latest).'
  )
  .option('--route <route>', 'Filter graph records to a route.')
  .option(
    '--dist-dir <directory>',
    'Read from an explicitly chosen build directory (defaults to .next).'
  )
  .action(async (directory: string, options: NextAnalyzeExportOptions) => {
    try {
      // Reject explicit capture/server options before the subcommand, but
      // ignore defaults and inherited PORT. Options after export are local.
      const captureOptions = [
        ['output', '--output'],
        ['profile', '--profile'],
        ['experimentalAppOnly', '--experimental-app-only'],
        ['mangling', '--no-mangling'],
        ['port', '--port'],
        ['snapshot', '--snapshot'],
      ]
      const offending = captureOptions
        .filter(([key]) => analyzeCommand.getOptionValueSource(key) === 'cli')
        .map(([, flag]) => flag)
      if (offending.length > 0) {
        throw new Error(
          `next analyze export cannot use capture/server options before export: ${offending.join(', ')}`
        )
      }
      const { nextAnalyzeExport } =
        require('../cli/next-analyze.js') as typeof import('../cli/next-analyze.js')
      nextAnalyzeExport(options, directory)
      // The synchronous exporter has completed every fd write, including slow pipes.
      process.exit(0)
    } catch (error) {
      console.error(error)
      process.exit(1)
    }
  })

program
  .command('dev', { isDefault: true })
  .description(
    'Starts Next.js in development mode with hot-code reloading, error reporting, and more.'
  )
  .argument(
    '[directory]',
    `A directory on which to build the application. ${italic(
      'If no directory is provided, the current directory will be used.'
    )}`
  )
  .addOption(
    new Option(
      '--inspect [[host:]port]',
      'Allows inspecting server-side code. See https://nextjs.org/docs/app/guides/debugging#server-side-code'
    ).argParser(parseValidInspectAddress)
  )
  .option('--turbo', 'Starts development mode using Turbopack.')
  .option('--turbopack', 'Starts development mode using Turbopack.')
  .option('--webpack', 'Starts development mode using the bundled webpack.')
  .option(
    '--custom-webpack',
    'Starts development mode using your project-installed webpack.'
  )
  .addOption(
    new Option(
      '-p, --port <port>',
      'Specify a port number on which to start the application.'
    )
      .argParser(parseValidPositiveInteger)
      .default(3000)
      .env('PORT')
  )
  .option(
    '-H, --hostname <hostname>',
    'Specify a hostname on which to start the application (default: 0.0.0.0).'
  )
  .option(
    '--disable-source-maps',
    "Don't start the Dev server with `--enable-source-maps`.",
    false
  )
  .option(
    '--experimental-https',
    'Starts the server with HTTPS and generates a self-signed certificate.'
  )
  .option('--experimental-https-key, <path>', 'Path to a HTTPS key file.')
  .option(
    '--experimental-https-cert, <path>',
    'Path to a HTTPS certificate file.'
  )
  .option(
    '--experimental-https-ca, <path>',
    'Path to a HTTPS certificate authority file.'
  )
  // `--server-fast-refresh` is hidden because it's the default behavior and
  // only needs to be explicitly passed to override a
  // `experimental.turbopackServerFastRefresh: false` in next.config. The
  // `--no-server-fast-refresh` negation is the meaningful user-facing flag.
  .addOption(new Option('--server-fast-refresh').default(undefined).hideHelp())
  .addOption(
    new Option('--no-server-fast-refresh', 'Disable server-side Fast Refresh')
  )
  .option(
    '--experimental-upload-trace, <traceUrl>',
    'Reports a subset of the debugging trace to a remote HTTP URL. Includes sensitive data.'
  )
  .option(
    '--experimental-next-config-strip-types',
    'Use Node.js native TypeScript resolution for next.config.(ts|mts)'
  )
  .option(
    '--experimental-cpu-prof',
    'Enable CPU profiling. Profiles are saved to .next-profiles/ on exit.'
  )
  .addOption(
    new Option(
      '--internal-trace [level]',
      'Enable Turbopack tracing. "all" (default) enables turbo-tasks level tracing, "overview" enables overview tracing.'
    )
      .choices(['all', 'overview'])
      .preset('all')
  )
  .action(
    (directory: string, options: NextDevOptions, { _optionValueSources }) => {
      if (options.experimentalNextConfigStripTypes) {
        process.env.__NEXT_NODE_NATIVE_TS_LOADER_ENABLED = 'true'
      }
      if (options.customWebpack || process.env.NEXT_PRIVATE_LOCAL_WEBPACK) {
        process.env.NEXT_PRIVATE_LOCAL_WEBPACK = path.resolve(
          process.env.NEXT_PRIVATE_DEV_DIR || directory || '.'
        )
      }
      if (options.experimentalCpuProf) {
        process.env.NEXT_CPU_PROF = '1'
        process.env.__NEXT_PRIVATE_CPU_PROFILE = 'dev-main'
      }
      if (options.internalTrace) {
        process.env.NEXT_TURBOPACK_TRACING =
          options.internalTrace === 'all'
            ? 'turbo-tasks'
            : String(options.internalTrace)
      }
      setupProfilesDir(directory || process.cwd())
      const portSource = _optionValueSources.port
      // Enable the Node.js compile cache before loading the dev CLI. The
      // forked dev server process enables it on its own.
      ;(
        require('../server/lib/enable-compile-cache') as typeof import('../server/lib/enable-compile-cache')
      ).enableCompileCache()
      import('../cli/next-dev.js').then((mod) =>
        mod.nextDev(options, portSource, directory)
      )
    }
  )
  .usage('[directory] [options]')

program
  .command('export', { hidden: true })
  .action(() => import('../cli/next-export.js').then((mod) => mod.nextExport()))
  .helpOption(false)

program
  .command('info')
  .description(
    'Prints relevant details about the current system which can be used to report Next.js bugs.'
  )
  .addHelpText(
    'after',
    `\nLearn more: ${cyan('https://nextjs.org/docs/api-reference/cli#info')}`
  )
  .option('--verbose', 'Collects additional information for debugging.')
  .action((options: NextInfoOptions) =>
    import('../cli/next-info.js').then((mod) => mod.nextInfo(options))
  )

program
  .command('start')
  .description(
    'Starts Next.js in production mode. The application should be compiled with `next build` first.'
  )
  .argument(
    '[directory]',
    `A directory on which to start the application. ${italic(
      'If no directory is provided, the current directory will be used.'
    )}`
  )
  .addOption(
    new Option(
      '-p, --port <port>',
      'Specify a port number on which to start the application.'
    )
      .argParser(parseValidPositiveInteger)
      .default(3000)
      .env('PORT')
  )
  .option(
    '-H, --hostname <hostname>',
    'Specify a hostname on which to start the application (default: 0.0.0.0).'
  )
  .addOption(
    new Option(
      '--inspect [[host:]port]',
      'Allows inspecting server-side code. See https://nextjs.org/docs/app/guides/debugging#server-side-code'
    ).argParser(parseValidInspectAddress)
  )
  .addOption(
    new Option(
      '--keepAliveTimeout <keepAliveTimeout>',
      'Specify the maximum amount of milliseconds to wait before closing inactive connections.'
    ).argParser(parseValidPositiveInteger)
  )
  .option(
    '--experimental-next-config-strip-types',
    'Use Node.js native TypeScript resolution for next.config.(ts|mts)'
  )
  .option(
    '--experimental-cpu-prof',
    'Enable CPU profiling. Profiles are saved to .next-profiles/ on exit.'
  )
  .option(
    '--experimental-new-server',
    'Use the experimental Switchyard server (requires a Switchyard binary).'
  )
  .action((directory: string, options: NextStartOptions) => {
    if (options.experimentalNextConfigStripTypes) {
      process.env.__NEXT_NODE_NATIVE_TS_LOADER_ENABLED = 'true'
    }
    if (options.experimentalCpuProf) {
      process.env.NEXT_CPU_PROF = '1'
      process.env.__NEXT_PRIVATE_CPU_PROFILE = 'start-main'
    }
    setupProfilesDir(directory || process.cwd())
    return import('../cli/next-start.js').then((mod) =>
      mod.nextStart(options, directory)
    )
  })
  .usage('[directory] [options]')

program
  .command('telemetry')
  .description(
    `Allows you to enable or disable Next.js' ${bold(
      'completely anonymous'
    )} telemetry collection.`
  )
  .addArgument(new Argument('[arg]').choices(['disable', 'enable', 'status']))
  .addHelpText('after', `\nLearn more: ${cyan('https://nextjs.org/telemetry')}`)
  .addOption(
    new Option('--enable', `Enables Next.js' telemetry collection.`).conflicts(
      'disable'
    )
  )
  .option('--disable', `Disables Next.js' telemetry collection.`)
  .action((arg: string, options: NextTelemetryOptions) =>
    import('../cli/next-telemetry.js').then((mod) =>
      mod.nextTelemetry(options, arg)
    )
  )

program
  .command('typegen')
  .description(
    'Generate TypeScript definitions for routes, pages, and layouts without running a full build.'
  )
  .argument(
    '[directory]',
    `A directory on which to generate types. ${italic(
      'If no directory is provided, the current directory will be used.'
    )}`
  )
  .option('--webpack', 'Use webpack when validating next.config.js')
  .action((directory: string, options: NextTypegenOptions) =>
    // ensure process exits after typegen completes so open handles/connections
    // don't cause process to hang
    import('../cli/next-typegen.js').then((mod) =>
      mod
        .nextTypegen(options, directory)
        .then(() => process.exit(0))
        .catch((err: unknown) => {
          // Without this, a failed typegen (e.g. `next.config` throwing) is
          // swallowed as an unhandled rejection that exits 0; surface it with a
          // non-zero exit so `next typegen && tsc` halts instead of running
          // against missing route types.
          console.error(
            '\n> Unexpected error while generating route types. Original error:\n'
          )
          console.error(err)
          process.exit(1)
        })
    )
  )
  .usage('[directory] [options]')

// `next experimental-check [what] <paths...>`: a path starts with a slash and the name of a
// check does not, so one command takes both.
program
  .command('experimental-check')
  .summary(
    'Checks pages on the development server and reports what Next.js knows about them.'
  )
  .description(
    `Checks pages on the development server and reports what Next.js knows about them.

  1. After an edit, check the paths it affects: next experimental-check /dashboard
     It opens each page in a browser for you, to catch errors and layout shifts.
  2. Fix what it finds. Each finding prints the command that checks it again.
  3. See what a click on a link to the page shows before its data is there:
     next experimental-check instant /dashboard --from /
  4. Check the caching: what a second visit to the page fetches again.
     next experimental-check requests /dashboard
  5. Use the app in a browser, or run its end-to-end tests: clicks, forms, flows
     across pages, and whether a change shows everywhere it should.
  6. Build once, when you are done. Only a production build shows links prefetching
     as it happens, and load times. What a link prefetches is in step 3.`
  )
  .argument(
    '[check]',
    'Run one check only, to iterate on a finding. Without it, every check runs except instant.'
  )
  .argument(
    '[paths...]',
    'Paths to check, as a visitor opens them, such as /dashboard or "/search?q=shoes". A route pattern such as "/blog/[slug]" is checked with the first path of its generateStaticParams.'
  )
  .option('--url <url>', 'Override automatic dev server discovery.')
  .option('--json', 'Output the result as JSON.')
  .option(
    '--width <pixels>',
    'Window width for the layout check, instead of 390 and 1280. Repeat it for several.',
    (value: string, widths: number[] = []) => {
      const width = Number(value)
      if (!Number.isInteger(width) || width < 200 || width > 4000) {
        throw new InvalidArgumentError('Pass a width from 200 to 4000.')
      }
      return [...widths, width]
    }
  )
  .option(
    '--from <path>',
    'Page the instant check follows a link from. By default, it looks for one.',
    (value: string) => {
      if (!value.startsWith('/')) {
        throw new InvalidArgumentError('Pass a path, such as /dashboard.')
      }
      return value
    }
  )
  .option(
    '--cookie <name=value>',
    'Cookie to open the paths with, such as the session of a signed-in user. Repeat it for several.',
    (value: string, cookies: string[] = []) => {
      // Also as a Cookie header has them: "a=1; b=2".
      const pairs = value.split(/;\s*/).filter(Boolean)
      // Not an InvalidArgumentError, which repeats the value: it can be a
      // session.
      if (
        pairs.length === 0 ||
        !pairs.every((pair) => /^[^\s=]+=/.test(pair))
      ) {
        console.error('Pass a cookie as --cookie "name=value".')
        process.exit(2)
      }
      return [...cookies, ...pairs]
    }
  )
  .action(
    async (
      first: string | undefined,
      rest: string[],
      options: NextCheckOptions
    ) => {
      const { nextCheck, isCheckName, CHECKS } =
        await import('../cli/next-check.js')
      // `next experimental-check /dashboard errors` means the same as `next experimental-check errors
      // /dashboard`: the name of a check never starts with a slash.
      const given = first === undefined ? rest : [first, ...rest]
      const named = [...new Set(given.filter(isCheckName))]
      if (named.length > 1) {
        console.error(
          `Name one check, or none to run all except instant: ${named.join(', ')}.`
        )
        process.exit(2)
      }
      const only = named[0]
      const args = given.filter((arg) => !isCheckName(arg))
      // `next experimental-check /a /b ./app-dir`: an argument that is not a path of the
      // app is the directory of the application. An absolute directory starts
      // with a slash too: it is the one that holds a project. Not the one the
      // command runs in, though: from `/app`, `/app` names the route.
      const holdsCwd = (dir: string) =>
        !path.relative(dir, process.cwd()).startsWith('..')
      // A relative argument has to hold a project too: `app/dashboard` is the
      // source of a route, not an application to check.
      const directory = args.find(
        (arg) =>
          existsSync(path.join(arg, 'package.json')) &&
          (!arg.startsWith('/') || !holdsCwd(arg))
      )
      const routes = args.filter(
        (arg) => arg !== directory && arg.startsWith('/')
      )
      // Anything else was meant as a path or is a typo: say so instead of
      // leaving it out of the check.
      const unknown = args.filter(
        (arg) => arg !== directory && !arg.startsWith('/')
      )
      if (unknown.length > 0) {
        console.error(
          `${unknown.join(', ')} ${unknown.length > 1 ? 'are' : 'is'} not a check, a path or the directory of the application.\nChecks: ${Object.keys(CHECKS).join(', ')}. A path starts with a slash: next experimental-check /${unknown[0].replace(/^\.?\/*/, '')}`
        )
        // 2 is a mistake in the command, 1 is errors found in the application.
        process.exit(2)
      }
      return nextCheck(options, only, routes, directory)
    }
  )
  .usage('[check] <paths...> [options]')
  .addHelpText(
    'after',
    `
Checks:
  errors     Server errors, and Cache Components validation. Part of every check.
  rendering  Whether the page is static, partially prerendered or dynamic.
  browser    Hydration errors, client errors and console warnings, in a headless browser.
  layout     What moves while a page loads, on a phone and on a laptop.
  instant    Only when named. The instant UI: what a person sees at a click on a link
             to the page, with what the link prefetched, then what comes later and
             what that waits for. It describes the page, and is never an error.
             Needs no build: what is not prefetched is held back on the dev server.
             To keep it as a test, use instant() from @next/playwright.
  requests   What the page fetches on the server, how long it takes and what starts
             after what. When named, also what a second visit fetches again.
             Needs experimental.agentVerification or requestInsights in next.config.
  lint       The project's own ESLint, on every file, and the React and Next.js rules
             that comments turn off. Takes no paths.

Examples:
  next experimental-check /dashboard
  next experimental-check /dashboard "/search?q=shoes"
  next experimental-check layout /dashboard --width 768
  next experimental-check instant /dashboard/settings --from /dashboard
  next experimental-check lint
  next experimental-check /account --cookie "session=<value>"`
  )
  // An unknown option is a mistake in the command too.
  .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2))

const nextVersion = process.env.__NEXT_VERSION || 'unknown'
program
  .command('upgrade')
  .aliases(['update', 'up'])
  .description(
    'Upgrade Next.js apps to desired versions with a single command.'
  )
  .argument(
    '[directory]',
    `A Next.js project directory to upgrade. ${italic(
      'If no directory is provided, the current directory will be used.'
    )}`
  )
  .usage('[directory] [options]')
  .option(
    '--revision <revision>',
    'Specify the target Next.js version using an NPM dist tag (e.g. "latest", "canary", "rc", "beta") or an exact version number (e.g. "15.0.0").',
    nextVersion.includes('-canary.')
      ? 'canary'
      : nextVersion.includes('-rc.')
        ? 'rc'
        : nextVersion.includes('-beta.')
          ? 'beta'
          : 'latest'
  )
  .option('--verbose', 'Verbose output', false)
  .addOption(
    new Option(
      '--agent [type]',
      'Upgrade with an agent to security, latest, or experimental-future. Defaults to security.'
    ).conflicts('revision')
  )
  .addOption(
    new Option(
      '--ci [policy]',
      'Set up scheduled GitHub upgrades with the security or latest policy.'
    ).conflicts(['agent', 'revision', 'internalNudgeId'])
  )
  // Keep nudge attribution available to agents without exposing it in public help.
  .addOption(new Option('--internal-nudge-id <id>').hideHelp())
  .action(async (directory, options) => {
    if (options.ci !== undefined) {
      const { setupUpgradeCI } = await import('../lib/upgrade/setup-ci.js')
      const result = await setupUpgradeCI({
        directory: directory ?? '.',
        policy: options.ci,
      })
      if (result.status === 'cancelled') {
        info('Setup cancelled.')
      }

      if (
        result.status === 'blocked' ||
        result.status === 'failed' ||
        result.status === 'cancelled'
      ) {
        process.exitCode = 1
      }

      return
    }

    const mod = await import('../cli/next-upgrade.js')
    await mod.spawnNextUpgrade(
      directory,
      options,
      options.internalNudgeId !== undefined
        ? { id: options.internalNudgeId, recipient: 'agent' }
        : null
    )
  })

program
  .command('experimental-test')
  .description(
    `Execute \`next/experimental/testmode\` tests using a specified test runner. The test runner defaults to 'playwright' if the \`experimental.defaultTestRunner\` configuration option or the \`--test-runner\` option are not set.`
  )
  .argument(
    '[directory]',
    `A Next.js project directory to execute the test runner on. ${italic(
      'If no directory is provided, the current directory will be used.'
    )}`
  )
  .argument(
    '[test-runner-args...]',
    'Any additional arguments or options to pass down to the test runner `test` command.'
  )
  .option(
    '--test-runner [test-runner]',
    `Any supported test runner. Options: ${bold(
      SUPPORTED_TEST_RUNNERS_LIST.join(', ')
    )}. ${italic(
      "If no test runner is provided, the Next.js config option `experimental.defaultTestRunner`, or 'playwright' will be used."
    )}`
  )
  .allowUnknownOption()
  .action(
    (directory: string, testRunnerArgs: string[], options: NextTestOptions) => {
      return import('../cli/next-test.js').then((mod) => {
        mod.nextTest(directory, testRunnerArgs, options)
      })
    }
  )
  .usage('[directory] [options]')

const requestInsights = program
  .command('experimental-request-insights')
  .description(
    'Diagnose slow or intermittent requests in a running Next.js dev server.'
  )

function parseRequestInsightsDuration(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(value)
  const duration = match
    ? Number(match[1]) *
      (match[2] === 'm' ? 60_000 : match[2] === 's' ? 1000 : 1)
    : NaN
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new InvalidArgumentError(
      'Expected a positive duration such as 500ms, 2s, or 1m.'
    )
  }
  return duration
}

requestInsights
  .command('legacy', { isDefault: true, hidden: true })
  .argument('[directory]')
  .option('--url <url>', 'Override automatic dev server discovery.')
  .option('--json', 'Output the raw Request Insights snapshot as JSON.')
  .addOption(
    new Option('--limit <count>', 'Maximum number of requests to return.')
      .argParser(parseValidPositiveInteger)
      .default(20)
  )
  .action((directory: string, options: ListRequestInsightsOptions) =>
    import('../cli/next-request-insights.js').then((mod) =>
      mod.listRequestInsights({ ...options, sort: 'newest' }, directory, true)
    )
  )

requestInsights.addHelpText(
  'after',
  `
Enable experimental.requestInsights in next.config.js or next.config.ts, then restart next dev.
List requests: next experimental-request-insights list
Learn more: ${cyan('https://nextjs.org/docs/app/guides/request-insights')}`
)

requestInsights
  .command('list')
  .alias('ls')
  .description('List recent Request Insights.')
  .argument(
    '[directory]',
    'A directory containing the Next.js application. Defaults to the current directory.'
  )
  .option('--url <url>', 'Override automatic dev server discovery.')
  .option('--json', 'Output request summaries as JSON.')
  .option('--route <route>', 'Match a route template or request URL pathname.')
  .addOption(
    new Option(
      '--longer-than <duration>',
      'Only show requests exceeding this duration (e.g. 2s).'
    ).argParser(parseRequestInsightsDuration)
  )
  .addOption(
    new Option('--sort <order>', 'Sort requests by newest or start time.')
      .choices(['newest', 'start'])
      .default('newest')
  )
  .addOption(
    new Option('--limit <count>', 'Maximum number of requests to return.')
      .argParser(parseValidPositiveInteger)
      .default(10)
  )
  .action((directory: string, options: ListRequestInsightsOptions) =>
    import('../cli/next-request-insights.js').then((mod) =>
      mod.listRequestInsights(options, directory)
    )
  )

requestInsights
  .command('get')
  .description('Inspect one request by ID.')
  .argument('<request-id>', 'A full request ID or unambiguous prefix.')
  .argument(
    '[directory]',
    'A directory containing the Next.js application. Defaults to the current directory.'
  )
  .option('--url <url>', 'Override automatic dev server discovery.')
  .option('--json', 'Output the complete request as JSON.')
  .action(
    (requestId: string, directory: string, options: GetRequestInsightOptions) =>
      import('../cli/next-request-insights.js').then((mod) =>
        mod.getRequestInsight(requestId, options, directory)
      )
  )

const internal = program
  .command('internal')
  .description(
    'Internal debugging commands. Use with caution. Not covered by semver.'
  )

// Agents use the pinned CLI to report completion after the upgrade has changed dependencies.
internal
  .command('report-agent-upgrade', { hidden: true })
  .argument('<run-id>', 'The upgrade run UUID.')
  .argument('<result>', 'The agent-reported success or failure result.')
  .action((runId: string, result: string) =>
    import('../cli/next-upgrade.js').then((mod) =>
      mod.reportAgentUpgradeAgentResult(runId, result)
    )
  )

internal
  .command('agent-feedback-instructions', { hidden: true })
  .option(
    '--dry-run',
    'Print report preview URLs without opening the review form.'
  )
  .action((options: { dryRun?: boolean }) =>
    import('../cli/internal/agent-feedback-instructions.js').then((mod) =>
      mod.agentFeedbackInstructionsCli(options)
    )
  )

internal
  .command('agent-feedback', { hidden: true })
  .argument(
    '[report]',
    'An unpadded base64url-encoded schema version 5 report. Reads from standard input when omitted.'
  )
  .option('--dry-run', 'Print the review URL without opening a browser.')
  .action((report: string | undefined, options: { dryRun?: boolean }) => {
    return import('../cli/internal/agent-feedback.js').then((mod) =>
      mod.nextFeedback(report, options)
    )
  })

internal
  .command('browser-warnings')
  .description(
    'Summarize recorded browser warnings and errors after visiting the app in next dev.'
  )
  .argument(
    '[directory]',
    'Project directory. Defaults to the current directory.'
  )
  .option(
    '--log-file <path>',
    'Read this log file instead of the project’s development log. Relative paths are resolved from the current directory.'
  )
  .action(
    async (directory: string | undefined, options: { logFile?: string }) => {
      const { browserWarningsCli } =
        await import('../cli/internal/browser-warnings.js')
      await browserWarningsCli(directory, options.logFile)
    }
  )

internal
  .command('trace')
  .alias('turbo-trace-server')
  .argument('file', 'Trace file to serve.')
  .addOption(
    new Option('-p, --port <port>', 'Override the port.').argParser(
      parseValidPositiveInteger
    )
  )
  .addOption(
    new Option(
      '--mcp-port <mcpPort>',
      'Port for the MCP (Model Context Protocol) server. Defaults to --port + 1.'
    ).argParser(parseValidPositiveInteger)
  )
  .action(
    (
      file: string,
      options: { port: number | undefined; mcpPort: number | undefined }
    ) => {
      return import('../cli/internal/turbo-trace-server.js').then((mod) =>
        mod.startTurboTraceServerCli(file, options.port, options.mcpPort)
      )
    }
  )

internal
  .command('query-trace')
  .description(
    'Query a running turbopack trace server (started with `next internal trace --mcp-port <port>`).'
  )
  .addOption(
    new Option(
      '--port <port>',
      'MCP port of the running trace server. Defaults to 5748.'
    ).argParser(parseValidPositiveInteger)
  )
  .addOption(
    new Option(
      '--parent <parent>',
      'Span ID to enumerate children of. Omit for root level.'
    )
  )
  .addOption(
    new Option(
      '--no-aggregated',
      'Disable aggregation of spans by name (aggregated by default).'
    )
  )
  .addOption(
    new Option(
      '--sort <mode>',
      'Sort mode: "value" for corrected duration descending, "name" for alphabetical, "allocations" for total allocated bytes descending, "persistent-allocations" for persistentAllocations descending.'
    ).choices(['value', 'name', 'allocations', 'persistent-allocations'])
  )
  .addOption(
    new Option(
      '--search <search>',
      'Substring filter on span name/category. Searches the whole subtree below --parent.'
    )
  )
  .addOption(
    new Option(
      '--max-depth <depth>',
      'Levels to descend for --search and --depth (default 32, also the cap).'
    ).argParser(parseValidPositiveInteger)
  )
  .addOption(
    new Option(
      '--depth <depth>',
      'Levels of descendants to nest inline under each span (default 1).'
    ).argParser(parseValidPositiveInteger)
  )
  .addOption(new Option('--json', 'Output as JSON instead of markdown.'))
  .addOption(
    new Option('--page <page>', 'Page number (1-based, default 1).').argParser(
      parseValidPositiveInteger
    )
  )
  .addOption(
    new Option(
      '--page-size <size>',
      'Spans per page (default 20, max 500).'
    ).argParser(parseValidPositiveInteger)
  )
  .addHelpText('after', ({ command }) => {
    const port = (command.opts() as { port?: number }).port ?? 5748
    return `\nExample:\n  next internal query-trace --port ${port} --parent <id>`
  })
  .action((options) =>
    import('../cli/internal/query-trace.js').then((mod) =>
      mod.queryTraceCli(options)
    )
  )

internal
  .command('post-build')
  .description(
    'Runs post-build optimization steps (e.g. Turbopack database compaction).'
  )
  .argument(
    '[directory]',
    `A directory on which to run post-build steps. ${italic(
      'If no directory is provided, the current directory will be used.'
    )}`
  )
  .action((directory: string, options: NextPostBuildOptions) => {
    return (
      require('../cli/next-post-build.js') as typeof import('../cli/next-post-build.js')
    )
      .nextPostBuild(options, directory)
      .then(() => process.exit(0))
  })
  .usage('[directory] [options]')

internal
  .command('upload-trace')
  .description(
    'Upload CPU profiles from .next-profiles/ to Vercel Blob storage.'
  )
  .argument(
    '[directory]',
    `The project directory containing .next-profiles/. ${italic(
      'If no directory is provided, the current directory will be used.'
    )}`
  )
  .action((directory: string) => {
    return import('../cli/internal/upload-trace.js').then((mod) =>
      mod.uploadTraceToBlob({ directory })
    )
  })
  .usage('[directory] [options]')

internal
  .command('static-routes-info')
  .description(
    'Analyze a built Next.js app and report per-route bundle sizes across server bundled JS, server source maps, server unbundled, client JS, client source maps, and client CSS categories. Loads executable build manifests. Only analyze builds you trust.'
  )
  .argument(
    '[directory]',
    `A directory containing the built Next.js application. ${italic(
      'If no directory is provided, the current directory will be used.'
    )}`
  )
  .option('--json', 'Output as JSON instead of markdown.')
  .option(
    '--limit <n>',
    'Only show the first N routes after sorting (totals always reflect all routes).',
    parseInt
  )
  .option(
    '--sort <key>',
    'Sort routes by: name (default, ascending), or one of client, client-js, client-css, client-map, server, server-bundled-js, server-unbundled, server-map, total (descending).'
  )
  .option(
    '--files',
    'Include the list of files (relative to the output directory) per category in the JSON output. Requires --json.'
  )
  .action(
    (
      directory: string,
      options: {
        json?: boolean
        limit?: number
        sort?: string
        files?: boolean
      }
    ) => {
      return import('../cli/internal/static-routes-info.js').then((mod) =>
        mod.staticRoutesInfoCli(options, directory)
      )
    }
  )
  .usage('[directory] [options]')

// Handle the removed command before dev parses its legacy options. An existing
// path named lint can still be the directory argument for the default command.
if (process.argv[2] === 'lint' && !existsSync('lint')) {
  program.error(
    'error: The next lint command has been removed in Next.js 16.\n' +
      'Run ESLint directly (for example, npx eslint .) or migrate your scripts with:\n' +
      '  npx @next/codemod@canary next-lint-to-eslint-cli .\n' +
      'Read more: https://nextjs.org/docs/app/guides/upgrading/version-16#next-lint-command'
  )
}

program.parse(process.argv)
