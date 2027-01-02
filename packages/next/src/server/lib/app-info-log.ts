import { loadEnvConfig } from '@next/env'
import * as inspector from 'inspector'
import * as Log from '../../build/output/log'
import { bold, purple, strikethrough } from '../../lib/picocolors'
import type { ConfiguredExperimentalFeature } from '../config'
import { bundlerName, getBundlerFromEnv } from '../../lib/bundler'
import {
  hasCurrentAgentUpgrade,
  removeAgentUpgradeFiles,
  writeAgentUpgradeFiles,
  hasCurrentAgentFeedback,
  hasCurrentAgentVerification,
  hasCurrentAgentRules,
  removeAgentFeedbackFiles,
  removeAgentVerificationFiles,
  removeAgentRulesFiles,
  writeAgentFeedbackFiles,
  writeAgentVerificationFiles,
  writeAgentFiles,
  type AgentFilesResult,
} from './generate-agent-files'

// Re-export the type for consumers
export type { ConfiguredExperimentalFeature }

/**
 * Logs basic startup info that doesn't require config.
 * Called before "Ready in X" to show immediate feedback.
 */
export function logStartInfo({
  networkUrl,
  appUrl,
  envInfo,
  logBundler,
}: {
  networkUrl: string | null
  appUrl: string | null
  envInfo?: string[]
  logBundler: boolean
}) {
  const versionSuffix = logBundler
    ? ` (${bundlerName(getBundlerFromEnv())})`
    : ''

  Log.bootstrap(
    `${bold(
      purple(`${Log.prefixes.ready} Next.js ${process.env.__NEXT_VERSION}`)
    )}${versionSuffix}`
  )
  if (appUrl) {
    Log.bootstrap(`- Local:         ${appUrl}`)
  }
  if (networkUrl) {
    Log.bootstrap(`- Network:       ${networkUrl}`)
  }
  const inspectorUrl = inspector.url()
  if (inspectorUrl) {
    // Could also parse this port from the inspector URL.
    // process.debugPort will always be defined even if the process is not being inspected.
    // The full URL seems noisy as far as I can tell.
    // Node.js will print the full URL anyway.
    const debugPort = process.debugPort
    Log.bootstrap(`- Debugger port: ${debugPort}`)
  }
  if (envInfo?.length) Log.bootstrap(`- Environments: ${envInfo.join(', ')}`)
}

/**
 * Logs experimental features and config-dependent info.
 * Called after getRequestHandlers completes.
 */
export function logExperimentalInfo({
  experimentalFeatures,
  cacheComponents,
  partialPrefetching,
}: {
  experimentalFeatures?: ConfiguredExperimentalFeature[]
  cacheComponents?: boolean
  partialPrefetching?: boolean
}) {
  if (cacheComponents) {
    Log.bootstrap(`- Cache Components enabled`)
  }

  if (partialPrefetching) {
    Log.bootstrap(`- Partial Prefetching enabled`)
  }

  if (experimentalFeatures?.length) {
    const { experimentalSchema } =
      require('../config-schema') as typeof import('../config-schema')
    Log.bootstrap(`- Experiments (use with caution):`)
    for (const exp of experimentalFeatures) {
      const isValid = Object.prototype.hasOwnProperty.call(
        experimentalSchema,
        exp.key
      )
      if (isValid) {
        const symbol =
          typeof exp.value === 'boolean'
            ? exp.value === true
              ? bold('✓')
              : bold('⨯')
            : '·'

        const suffix =
          typeof exp.value === 'number' || typeof exp.value === 'string'
            ? `: ${JSON.stringify(exp.value)}`
            : ''

        const reason = exp.reason ? ` (${exp.reason})` : ''

        Log.bootstrap(`  ${symbol} ${exp.key}${suffix}${reason}`)
      } else {
        Log.bootstrap(
          `  ? ${strikethrough(exp.key)} (invalid experimental key)`
        )
      }
    }
  }

  // New line after the bootstrap info
  Log.info('')
}

/**
 * Keep the agent-rules block in sync with next.config.
 * Disabling it removes only that managed block.
 */
export async function syncAgentRulesForDev(
  dir: string,
  enabled: boolean
): Promise<AgentFilesResult | null> {
  if (!enabled) return removeAgentRulesFiles(dir)
  if (hasCurrentAgentRules(dir)) return null

  return writeAgentFiles(dir)
}

/**
 * Keep the opt-in agent-feedback block in sync with next.config.
 * Disabling it removes only that managed block.
 */
export async function syncAgentFeedbackForDev(
  dir: string,
  enabled: boolean
): Promise<AgentFilesResult | null> {
  if (!enabled) return removeAgentFeedbackFiles(dir)
  if (hasCurrentAgentFeedback(dir)) return null

  return writeAgentFeedbackFiles(dir)
}

/**
 * Keep the opt-in verification block in sync with next.config.
 * Disabling it removes only that managed block.
 */
export async function syncAgentVerificationForDev(
  dir: string,
  enabled: boolean
): Promise<AgentFilesResult | null> {
  if (!enabled) return removeAgentVerificationFiles(dir)
  if (hasCurrentAgentVerification(dir)) return null

  return writeAgentVerificationFiles(dir)
}

/**
 * Sync upgrade delegation using the reminder policy independently of agentRules.
 * Disabling reminders removes only this managed block.
 */
export async function syncAgentUpgradeForDev(
  dir: string,
  enabled: boolean
): Promise<AgentFilesResult | null> {
  if (!enabled) {
    return removeAgentUpgradeFiles(dir)
  }
  if (hasCurrentAgentUpgrade(dir)) {
    return null
  }

  return writeAgentUpgradeFiles(dir)
}

/**
 * Gets environment info for logging. Fast operation that doesn't require config.
 */
export function getEnvInfo(dir: string): string[] {
  const { loadedEnvFiles } = loadEnvConfig(dir, true, console, false)
  return loadedEnvFiles.map((f) => f.path)
}
