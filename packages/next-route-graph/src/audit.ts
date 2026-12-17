import { Analysis } from './analysis'
import { readConfig } from './config'
import { tableRules } from './table-rules'
import { dataRules } from './data-rules'
import { reactRules } from './react-rules'
import { guardRules } from './guards'
import { contractRules } from './contract-rules'
import { shellRules } from './shell-rules'
import type { RouteManifest } from './index'

export function auditProject(
  root: string,
  manifest: RouteManifest,
  config = readConfig(root)
) {
  const a = new Analysis(root, manifest, config.rules)
  dataRules(a)
  if (config.plugins.has('drizzle')) tableRules(a)
  reactRules(a)
  guardRules(a)
  contractRules(a)
  shellRules(a)
  const diagnostics = a.diagnostics.sort(
    (x, y) =>
      x.location.file.localeCompare(y.location.file) ||
      x.location.line - y.location.line ||
      x.location.column - y.location.column ||
      x.ruleId.localeCompare(y.ruleId)
  )
  return {
    diagnostics,
    summary: {
      errors: diagnostics.filter((d) => d.severity === 'error').length,
      warnings: diagnostics.filter((d) => d.severity === 'warn').length,
    },
  }
}
