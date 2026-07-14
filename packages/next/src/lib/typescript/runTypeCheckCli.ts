import path from 'node:path'

import { CompileError } from '../compile-error'
import { loadTsConfigOptions } from './loadTsConfig'
import type { TypeCheckResult } from './runTypeCheck'
import {
  getTypeScriptConfigurationCli,
  runTypeScriptCli,
} from './runTypeScriptCli'

/**
 * Reads the config in this process, because asking `tsc` for it means running
 * it twice. Only asks `tsc` when we can't tell which files the config extends.
 */
async function isIncremental(options: {
  baseDir: string
  tsConfigPath: string
  tscPath: string
}): Promise<boolean> {
  try {
    const { incremental, composite, isUncertain } = loadTsConfigOptions(
      options.tsConfigPath
    )
    if (!isUncertain) {
      return Boolean(incremental || composite)
    }
  } catch {
    // `tsc` reports errors in the config.
  }

  const { compilerOptions } = await getTypeScriptConfigurationCli(options)
  return Boolean(compilerOptions.incremental || compilerOptions.composite)
}

export async function runTypeCheckCli({
  baseDir,
  tsConfigPath,
  tscPath,
  cacheDir,
  onFirstOutput,
}: {
  baseDir: string
  tsConfigPath: string
  tscPath: string
  cacheDir?: string
  /**
   * Called once when `tsc` first produces output. Used to stop the build
   * spinner so it does not sit above the diagnostics.
   */
  onFirstOutput?: () => void
}): Promise<TypeCheckResult> {
  const incremental = await isIncremental({ baseDir, tsConfigPath, tscPath })
  const args = [
    '--project',
    tsConfigPath,
    '--noEmit',
    '--declarationMap',
    'false',
    '--emitDeclarationOnly',
    'false',
  ]

  if (incremental && cacheDir) {
    args.push(
      // `--tsBuildInfoFile` is an error without it.
      '--incremental',
      '--tsBuildInfoFile',
      path.join(cacheDir, '.tsbuildinfo')
    )
  }

  const result = await runTypeScriptCli({
    cwd: baseDir,
    tscPath,
    args,
    onFirstOutput,
  })

  if (result.exitCode !== 0) {
    throw new CompileError()
  }

  return {
    incremental,
  }
}
