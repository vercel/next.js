const { version: nextVersion } = require('next/package.json')

export const cacheComponentsEnabled =
  process.env.__NEXT_CACHE_COMPONENTS === 'true'

export function getPreambleOutput(cliOutput: string): string {
  const lines: string[] = []

  for (const line of cliOutput.split('\n')) {
    // React version warnings are covered by the dedicated React version test.
    if (line.includes('React 18 support is deprecated')) {
      continue
    }

    if (line.includes('Creating an optimized production build')) {
      break
    }

    lines.push(
      line
        .replace(nextVersion, 'x.y.z')
        // The config evaluation timing varies between runs, so normalize it to
        // keep the snapshot stable (e.g. "took 21ms" -> "took N").
        .replace(/(Running .* took )[\d.]+(ms|s|min)/, '$1N')
    )
  }

  return lines.join('\n').trim()
}

export function getPrerenderOutput(cliOutput: string): string {
  let foundPrerenderingLine = false
  const lines: string[] = []

  for (const line of cliOutput.split('\n')) {
    if (line.includes('Collecting page data')) {
      foundPrerenderingLine = true
      continue
    }

    if (foundPrerenderingLine && !line.includes('Generating static pages')) {
      lines.push(
        line.replace(/at \w+ \(.next[^)]+\)/, 'at x (<next-dist-dir>)')
      )
      if (line.includes('exiting the build')) {
        break
      }
    }
  }

  return lines.join('\n').trim()
}
