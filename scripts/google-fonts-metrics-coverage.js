// @ts-check
// Reports which Google Fonts catalog families have no precalculated fallback
// metrics in the pinned `@capsizecss/metrics` package. Without metrics,
// `next/font/google` skips the size-adjusted fallback font for that family and
// logs a warning. The report is informational only and never fails.
//
// Only the already installed (reviewed) metrics package is loaded. The latest
// published version is read from npm registry metadata as data, without
// installing or running it.

const path = require('path')
const fs = require('fs')
const semver = require('semver')

const METRICS_PACKAGE = '@capsizecss/metrics'
const NEXT_PACKAGE_DIR = path.join(__dirname, '../packages/next')

/**
 * Metrics key used by webpack (`formatName` in
 * packages/next/src/server/font-utils.ts). Keep in sync.
 * @param {string} str
 */
function getWebpackMetricsKey(str) {
  return str
    .replace(/(?:^\w|[A-Z]|\b\w)/g, function (word, index) {
      return index === 0 ? word.toLowerCase() : word.toUpperCase()
    })
    .replace(/\s+/g, '')
}

// Rust `regex` (Unicode by default) `\w`, and Rust `char::is_whitespace`.
const RUST_WORD_CHAR = /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]/u
const RUST_WHITESPACE = /\p{White_Space}/gu

/**
 * Metrics key used by Turbopack (`format_fallback_font_name` in
 * crates/next-core/src/next_font/google/font_fallback.rs). Keep in sync.
 * `Regex::replace` only rewrites the first match of
 * `(?:^\w|[A-Z]|\b\w)`, which is always the first (Unicode) word character, so
 * only that character is lowercased and later words keep their original case.
 * @param {string} str
 */
function getTurbopackMetricsKey(str) {
  return str
    .replace(RUST_WORD_CHAR, (char) => char.toLowerCase())
    .replace(RUST_WHITESPACE, '')
}

/**
 * @param {string[]} families
 * @param {Record<string, unknown>} metricsCollection
 * @returns {{ family: string, bundlers: string[] }[]}
 */
function findMissingFamilies(families, metricsCollection) {
  const missing = []
  for (const family of families) {
    const bundlers = []
    if (!Object.hasOwn(metricsCollection, getWebpackMetricsKey(family))) {
      bundlers.push('webpack')
    }
    if (!Object.hasOwn(metricsCollection, getTurbopackMetricsKey(family))) {
      bundlers.push('Turbopack')
    }
    if (bundlers.length > 0) {
      missing.push({ family, bundlers })
    }
  }
  return missing
}

/**
 * Load the metrics collection and version installed for packages/next.
 */
function loadInstalledMetrics() {
  const resolveOptions = { paths: [NEXT_PACKAGE_DIR] }
  const { entireMetricsCollection } = require(
    require.resolve(
      `${METRICS_PACKAGE}/entireMetricsCollection`,
      resolveOptions
    )
  )
  if (!entireMetricsCollection || typeof entireMetricsCollection !== 'object') {
    throw new Error('Unexpected shape of entireMetricsCollection export')
  }
  const { version } = require(
    require.resolve(`${METRICS_PACKAGE}/package.json`, resolveOptions)
  )
  return { version: String(version), collection: entireMetricsCollection }
}

/**
 * Read the `latest` dist-tag from the npm registry. Returns `null` on failure.
 * @returns {Promise<string | null>}
 */
async function fetchLatestMetricsVersion() {
  try {
    const res = await fetch(
      `https://registry.npmjs.org/${METRICS_PACKAGE.replace('/', '%2F')}`,
      {
        headers: { Accept: 'application/vnd.npm.install-v1+json' },
        signal: AbortSignal.timeout(15_000),
      }
    )
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`)
    }
    const latest = (await res.json())?.['dist-tags']?.latest
    return typeof latest === 'string' && semver.valid(latest) ? latest : null
  } catch (err) {
    console.warn(`Could not fetch latest ${METRICS_PACKAGE} version:`, err)
    return null
  }
}

/**
 * Escape catalog-provided text for a Markdown table cell.
 * @param {string} text
 */
function escapeTableCell(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
}

/**
 * @param {object} options
 * @param {string[]} options.families
 * @param {{ version: string, collection: Record<string, unknown> } | null} options.metrics
 * @param {string | null} options.latestVersion
 */
function renderReport({ families, metrics, latestVersion }) {
  const lines = ['### Fallback font metrics coverage', '']
  const pinned = metrics ? metrics.version : 'unknown'
  lines.push(
    `- Pinned \`${METRICS_PACKAGE}\` (\`packages/next/package.json\`): \`${pinned}\``,
    `- Latest on npm: ${latestVersion ? `\`${latestVersion}\`` : 'unavailable'}`
  )

  if (!metrics) {
    lines.push(
      '',
      'Coverage unavailable: could not load the installed metrics (see the workflow logs).'
    )
    return lines.join('\n') + '\n'
  }

  const missing = findMissingFamilies(families, metrics.collection)
  lines.push(
    `- Catalog families: ${families.length}`,
    `- Families without metrics: ${missing.length}`,
    ''
  )

  if (missing.length === 0) {
    lines.push('All catalog families have fallback metrics. ✅')
    return lines.join('\n') + '\n'
  }

  lines.push(
    'The listed bundlers generate no size-adjusted fallback font for these families and log a missing font override warning that suggests `adjustFontFallback: false`.'
  )
  const canBump =
    latestVersion &&
    semver.valid(metrics.version) &&
    semver.gt(latestVersion, metrics.version)
  if (canBump) {
    lines.push(
      '',
      `\`${latestVersion}\` is newer than the pinned version and may add these families. Consider bumping \`${METRICS_PACKAGE}\` in \`packages/next/package.json\` (pnpm's \`minimumReleaseAge\` applies).`
    )
  }
  lines.push(
    '',
    '<details>',
    `<summary>Missing families (${missing.length})</summary>`,
    '',
    '| Family | Missing for |',
    '| --- | --- |',
    ...missing.map(
      ({ family, bundlers }) =>
        `| ${escapeTableCell(family)} | ${bundlers.join(', ')} |`
    ),
    '',
    '</details>'
  )
  return lines.join('\n') + '\n'
}

/**
 * Build the coverage report for the given catalog families. Never throws.
 * @param {string[]} families
 * @param {{ loadMetrics?: typeof loadInstalledMetrics, fetchLatestVersion?: typeof fetchLatestMetricsVersion }} [deps]
 */
async function generateMetricsCoverageReport(families, deps = {}) {
  const {
    loadMetrics = loadInstalledMetrics,
    fetchLatestVersion = fetchLatestMetricsVersion,
  } = deps
  try {
    let metrics = null
    try {
      metrics = loadMetrics()
    } catch (err) {
      console.warn(`Could not load ${METRICS_PACKAGE}:`, err)
    }
    const latestVersion = await fetchLatestVersion()
    return renderReport({ families, metrics, latestVersion })
  } catch (err) {
    console.warn('Could not generate font metrics coverage report:', err)
    return '### Fallback font metrics coverage\n\nCoverage unavailable: report generation failed.\n'
  }
}

/**
 * Print the report and write it to the automation summary file and the
 * GitHub Actions job summary when available. Never throws.
 * @param {string} report
 */
function publishMetricsCoverageReport(report) {
  console.log(report)
  for (const file of [
    process.env.AUTOMATED_UPDATE_SUMMARY_FILE,
    process.env.GITHUB_STEP_SUMMARY,
  ]) {
    if (!file) continue
    try {
      fs.appendFileSync(file, report + '\n')
    } catch (err) {
      console.warn(`Could not write coverage report to ${file}:`, err)
    }
  }
}

module.exports = {
  getWebpackMetricsKey,
  getTurbopackMetricsKey,
  findMissingFamilies,
  renderReport,
  generateMetricsCoverageReport,
  publishMetricsCoverageReport,
}
