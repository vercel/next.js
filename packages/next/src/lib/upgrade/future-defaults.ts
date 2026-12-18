import type { NextConfigComplete } from '../../server/config-shared'
import semver from 'next/dist/compiled/semver'
import { findDir } from '../find-pages-dir'

export type UpgradeDocument = `docs/${string}.md` | `skills/${string}/SKILL.md`

type FutureDefault = {
  name: string
  availableSince: string
  isAdopted(
    config: Pick<NextConfigComplete, 'cacheComponents'>,
    migratePages: boolean
  ): boolean
  adoptionDoc: readonly UpgradeDocument[]
  optimizationDoc: readonly UpgradeDocument[]
  isApplicable(directory: string, migratePages: boolean): boolean
}

export const futureDefaults = [
  // TODO: Add `partialPrefetching` after the Cache Components Future Default
  // workflow is proven end to end.
  {
    name: 'Cache Components',
    availableSince: '16.3.0',
    // An enabled flag says nothing about the remaining Pages Router UI.
    isAdopted: (config, migratePages) =>
      config.cacheComponents === true && !migratePages,
    adoptionDoc: [
      'docs/app/guides/migrating-to-cache-components.md',
      'skills/next-cache-components-adoption/SKILL.md',
    ],
    optimizationDoc: ['skills/next-cache-components-optimizer/SKILL.md'],
    isApplicable: (directory, migratePages) =>
      migratePages || findDir(directory, 'app') !== null,
  },
] as const satisfies readonly FutureDefault[]

export type FutureDefaultEntry = (typeof futureDefaults)[number]

export function getPendingFutureDefaults(
  directory: string,
  config: Pick<NextConfigComplete, 'cacheComponents'>,
  version: string,
  migratePages = false
) {
  if (
    !semver.valid(version) ||
    (semver.prerelease(version) && semver.prerelease(version)?.[0] !== 'canary')
  ) {
    return []
  }
  return futureDefaults.filter(
    (entry) =>
      semver.gte(version, entry.availableSince) &&
      !entry.isAdopted(config, migratePages) &&
      entry.isApplicable(directory, migratePages)
  )
}
