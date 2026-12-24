module.exports = function (
  url: string | { __esModule?: boolean; default?: string },
  options?: { hash?: string; needQuotes?: boolean }
) {
  if (!options) {
    options = {}
  }

  url = url && typeof url === 'object' && url.__esModule ? url.default! : url

  if (typeof url !== 'string') {
    return url
  } // If url is already wrapped in quotes, remove them

  if (/^['"].*['"]$/.test(url)) {
    url = url.slice(1, -1)
  }

  if (options.hash) {
    url += options.hash
  } // Should url be wrapped?
  // See https://drafts.csswg.org/css-values-3/#urls

  if (/["'() \t\n]/.test(url) || options.needQuotes) {
    return '"'.concat(url.replace(/"/g, '\\"').replace(/\n/g, '\\n'), '"')
  }

  return url
}
