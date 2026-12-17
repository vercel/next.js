/**
 * Shared utilities for our 2 transform implementations.
 */

import path from 'path'
import type { Channel as Ipc } from '../types'
import { type StructuredError } from '../error'
import { type StackFrame } from '../compiled/stacktrace-parser'

export type IpcInfoMessage =
  | {
      type: 'dependencies'
      envVariables?: string[]
      directories?: Array<[string, string]>
      filePaths?: string[]
      buildFilePaths?: string[]
      buildDependencyRequests?: Array<[string, boolean]>
      loadedBuildFilePaths?: string[]
      buildModulePaths?: string[]
      loaderResolutions?: Array<[string[], string, string]>
      buildModuleRequests?: Array<[string, string, string]>
    }
  | {
      type: 'emittedError'
      severity: 'warning' | 'error'
      error: StructuredError
    }
  | {
      type: 'log'
      logs: Array<{
        time: number
        logType: string
        args: any[]
        trace?: StackFrame[]
      }>
    }

export type IpcRequestMessage =
  | {
      type: 'resolve'
      options: any
      lookupPath: string
      request: string
    }
  | {
      type: 'trackFileRead'
      file: string
    }
  | {
      type: 'trackDirectoryRead'
      directory: string
      recursive: boolean
    }
  | {
      type: 'trackFileStat'
      file: string
    }
  | {
      type: 'importModule'
      lookupPath: string
      request: string
    }

export type TransformIpc = Ipc<IpcInfoMessage, IpcRequestMessage>

// Patch process.env to track which env vars are read
const originalEnv = process.env
const readEnvVars = new Set<string>()
process.env = new Proxy(originalEnv, {
  get(target, prop) {
    if (typeof prop === 'string') {
      // We register the env var as dependency on the
      // current transform and all future transforms
      // since the env var might be cached in module scope
      // and influence them all
      readEnvVars.add(prop)
    }
    return Reflect.get(target, prop)
  },
  set(target, prop, value) {
    return Reflect.set(target, prop, value)
  },
})

export function getReadEnvVariables(): string[] {
  return Array.from(readEnvVars)
}

export function normalizeEmittedFileName(name: string): string {
  const queryIndex = name.indexOf('?')
  if (queryIndex !== -1) {
    name = name.slice(0, queryIndex)
  }
  if (path.sep !== '/') {
    name = name.replaceAll(path.sep, '/')
  }
  name = name.replace(/^\/+/, '')
  if (name === '') {
    return ''
  }
  // Keep trailing `.` / `..` segments as directory paths so `a/.` and `a/b/..`
  // aren't normalized into a regular file name `a`.
  return path.posix.normalize(/(?:^|\/)\.\.?$/.test(name) ? `${name}/` : name)
}
