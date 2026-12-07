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

// Export diagnostics can include both a page template and a concrete path.
// Leave room for nested routes while bounding the escaped text in each label.
const MAX_LOGGED_EXPORT_PATH_LENGTH = 1024

export function formatLoggedExportPath(path: string): string {
  // Bound the input before escaping control characters and limit the output
  // too, since an escape sequence can take up several characters.
  const prefix = path.slice(0, MAX_LOGGED_EXPORT_PATH_LENGTH + 1)
  // eslint-disable-next-line no-control-regex
  const escaped = prefix.replace(/[\u0000-\u001f\u007f-\u009f]/g, (char) => {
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
  return escaped.length > MAX_LOGGED_EXPORT_PATH_LENGTH
    ? escaped.slice(0, MAX_LOGGED_EXPORT_PATH_LENGTH - 1) + '…'
    : escaped
}
