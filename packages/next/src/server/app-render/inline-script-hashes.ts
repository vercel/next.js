import { createHash } from 'crypto'

import type { SubresourceIntegrityAlgorithm } from '../../build/webpack/plugins/subresource-integrity-plugin'

const INLINE_SCRIPT_REGEX =
  /<script(?<attributes>[^>]*)>(?<body>[\s\S]*?)<\/script\s*>/gi
const SRC_ATTRIBUTE_REGEX = /\ssrc[\s=]/i
const UNSAFE_INLINE_SOURCE = `'unsafe-inline'`
const DEFAULT_ALGORITHM: SubresourceIntegrityAlgorithm = 'sha256'

export function collectInlineScriptHashes(
  html: string,
  algorithm: SubresourceIntegrityAlgorithm = DEFAULT_ALGORITHM
): string[] {
  const hashes = new Set<string>()

  for (const match of html.matchAll(INLINE_SCRIPT_REGEX)) {
    const { attributes = '', body = '' } = match.groups ?? {}

    if (SRC_ATTRIBUTE_REGEX.test(attributes) || !body) {
      continue
    }

    const digest = createHash(algorithm).update(body, 'utf8').digest('base64')

    hashes.add(`'${algorithm}-${digest}'`)
  }

  return Array.from(hashes)
}

export function withInlineScriptHashes(
  cspHeaderValue: string,
  hashes: string[]
): string {
  if (hashes.length === 0) {
    return cspHeaderValue
  }

  return cspHeaderValue
    .split(',')
    .map((policy) => addHashesToPolicy(policy, hashes))
    .join(',')
}

function addHashesToPolicy(policy: string, hashes: string[]): string {
  const directives = policy.split(';')

  const index =
    findDirective(directives, 'script-src-elem') ??
    findDirective(directives, 'script-src') ??
    findDirective(directives, 'default-src')

  if (index === undefined || directives[index].includes(UNSAFE_INLINE_SOURCE)) {
    return policy
  }

  directives[index] = `${directives[index].trimEnd()} ${hashes.join(' ')}`

  return directives.join(';')
}

function findDirective(directives: string[], name: string): number | undefined {
  const index = directives.findIndex(
    (directive) => directive.trim().split(/\s+/)[0]?.toLowerCase() === name
  )

  return index === -1 ? undefined : index
}
