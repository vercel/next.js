import type { NextConfigComplete } from '../server/config-shared'
import type { ExportPathEntry } from './types'

export function hasCustomExportOutput(config: NextConfigComplete) {
  // In the past, a user had to run "next build" to generate
  // ".next" (or whatever the distDir) followed by "next export"
  // to generate "out" (or whatever the outDir). However, when
  // "output: export" is configured, "next build" does both steps.
  // In this mode, a custom distDir names the export destination.
  return config.output === 'export' && config.distDir !== '.next'
}

export function getBuildDistDir(config: NextConfigComplete): string {
  // A custom distDir is the export destination in this mode. Build artifacts
  // and manifests still live in .next until they are exported.
  return hasCustomExportOutput(config) ? '.next' : config.distDir
}

export function getExportPathPageKey({
  page,
  path,
}: Pick<ExportPathEntry, 'page' | 'path'>): string {
  return page !== path ? `${page}: ${path}` : path
}

// Route paths are user-controlled. Escape control characters so a path can't
// forge additional log lines or terminal output, and cap the length to avoid
// log flooding. Paths at or below the cap are logged in full.
const MAX_LOGGED_EXPORT_PATH_LENGTH = 100
const TRUNCATED_LOGGED_EXPORT_PATH_LENGTH = 90

export function formatLoggedExportPath(path: string): string {
  const truncated =
    path.length > MAX_LOGGED_EXPORT_PATH_LENGTH
      ? path.slice(0, TRUNCATED_LOGGED_EXPORT_PATH_LENGTH) + '…'
      : path

  // Leave benign paths untouched so normal build output is unchanged.
  // C0 controls (including newline and tab), DEL, and C1 controls are escaped.
  // eslint-disable-next-line no-control-regex
  return truncated.replace(/[\u0000-\u001f\u007f-\u009f]/g, (char) => {
    switch (char) {
      case '\n':
        return '\\n'
      case '\r':
        return '\\r'
      case '\t':
        return '\\t'
      default:
        return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
    }
  })
}
