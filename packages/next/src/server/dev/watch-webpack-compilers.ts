import type { webpack } from 'next/dist/compiled/webpack/webpack'
import {
  store as consoleStore,
  type OutputState,
} from '../../build/output/store'
import { COMPILER_NAMES } from '../../shared/lib/constants'
import type { CompilerNameValues } from '../../shared/lib/constants'
import formatWebpackMessages from '../../shared/lib/format-webpack-messages'
import { teardownTraceSubscriber } from '../../build/swc'
import { startCompilePathSpan, type CompileOutcome } from './compile-trace'

const compilerNames = [
  COMPILER_NAMES.client,
  COMPILER_NAMES.server,
  COMPILER_NAMES.edgeServer,
] as const

type CompilerStatus =
  | { loading: true }
  | {
      loading: false
      totalModulesCount: number
      errors: string[] | null
      warnings: string[] | null
    }

export function watchCompilers(
  client: webpack.Compiler,
  server: webpack.Compiler,
  edgeServer: webpack.Compiler
) {
  let finishCompileSpan: ReturnType<typeof startCompilePathSpan> | undefined
  let batchFailed = false
  const compilers = {
    [COMPILER_NAMES.client]: client,
    [COMPILER_NAMES.server]: server,
    [COMPILER_NAMES.edgeServer]: edgeServer,
  }
  const status: Record<CompilerNameValues, CompilerStatus> = {
    [COMPILER_NAMES.client]: { loading: true },
    [COMPILER_NAMES.server]: { loading: true },
    [COMPILER_NAMES.edgeServer]: { loading: true },
  }
  const building = new Set<CompilerNameValues>(compilerNames)
  let closed = false
  let trigger: string | undefined = 'initial'
  let url: string | undefined

  function publishLoading() {
    // Keep the first route trigger for the lifetime of this batch.
    if (!finishCompileSpan && trigger && trigger !== 'initial') {
      finishCompileSpan = startCompilePathSpan(trigger)
    }
    consoleStore.setState(
      {
        bootstrap: false,
        appUrl: consoleStore.getState().appUrl!,
        loading: true,
        trigger,
        url,
      } as OutputState,
      true
    )
  }

  function stopCompileSpan(outcome: CompileOutcome) {
    const finish = finishCompileSpan
    finishCompileSpan = undefined
    const finalOutcome = batchFailed ? 'error' : outcome
    batchFailed = false
    finish?.(finalOutcome)
  }

  publishLoading()

  function tapCompiler(key: CompilerNameValues) {
    const compiler = compilers[key]
    compiler.hooks.invalid.tap(`NextJsInvalid-${key}`, () => {
      if (closed) return
      status[key] = { loading: true }
      building.add(key)
      publishLoading()
    })
    compiler.hooks.failed.tap(`NextJsFailed-${key}`, () => {
      if (closed) return
      trigger = url = undefined
      stopCompileSpan('error')
      teardownTraceSubscriber()
    })
    compiler.hooks.done.tap(`NextJsDone-${key}`, (stats: webpack.Stats) => {
      if (closed) return
      const { errors, warnings } = formatWebpackMessages(
        stats.toJson({ preset: 'errors-warnings', moduleTrace: true })
      )
      batchFailed ||= Boolean(errors?.length)
      status[key] = {
        loading: false,
        totalModulesCount: stats.compilation.modules.size,
        errors: errors?.length ? errors : null,
        warnings: warnings?.length ? warnings : null,
      }

      // A compiler can finish without a corresponding invalidation hook.
      // Include its diagnostics in this batch even if it wasn't marked loading.
      building.add(key)

      if (compilerNames.some((name) => status[name].loading)) {
        publishLoading()
        return
      }

      // Errors are displayed in client → server → edge priority order.
      let firstErrors: string[] | null = null
      let totalModulesCount = 0
      const allWarnings: string[] = []
      for (const name of compilerNames) {
        const result = status[name]
        if (result.loading) continue
        if (building.has(name)) {
          firstErrors ??= result.errors
          totalModulesCount += result.totalModulesCount
        }
        if (result.warnings) allWarnings.push(...result.warnings)
      }
      if (building.size) {
        stopCompileSpan('ok')
        teardownTraceSubscriber()
      }
      building.clear()
      if (stats.compilation.modules.size > 0) trigger = url = undefined

      consoleStore.setState(
        {
          bootstrap: false,
          appUrl: consoleStore.getState().appUrl!,
          loading: false,
          typeChecking: false,
          totalModulesCount,
          hasEdgeServer: true,
          errors: firstErrors,
          warnings: !firstErrors && allWarnings.length ? allWarnings : null,
        } as OutputState,
        true
      )
    })
  }

  compilerNames.forEach(tapCompiler)

  return {
    reportTrigger(path: string, requestUrl?: string) {
      if (closed) return
      trigger = path
      url = requestUrl
      if (building.size) publishLoading()
    },
    close() {
      closed = true
      stopCompileSpan('interrupted')
      teardownTraceSubscriber()
    },
  }
}
