const { load, JSON_SCHEMA } = require('js-yaml')
const { bundledDocPath } = require('./taskfile-doc-links')

function docIndexEntry(file, source) {
  const path = bundledDocPath(file)
  const yaml = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  const data = yaml ? load(yaml[1], { schema: JSON_SCHEMA }) : null
  if (String(data?.version).trim().toLowerCase() === 'draft') return null
  const title = String(data?.title || path.split('/').at(-1))
    .replace(/\s+/g, ' ')
    .replace(/[\\[\]]/g, '\\$&')
  const description =
    typeof data?.description === 'string'
      ? data.description.trim().replace(/\s+/g, ' ')
      : ''
  // Keep the numbered source path for ordering, but link to the installed path.
  return { sourcePath: file.replaceAll('\\', '/'), path, title, description }
}

function renderDocIndex(entries) {
  const groups = {
    'App Router': [],
    'Pages Router': [],
    'Architecture and community': [],
    'Errors and warnings': [],
  }
  for (const { path, title, description } of entries
    .filter(Boolean)
    .sort((a, b) =>
      a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0
    )) {
    const group = path.startsWith('app/')
      ? 'App Router'
      : path.startsWith('pages/')
        ? 'Pages Router'
        : path.startsWith('messages/')
          ? 'Errors and warnings'
          : 'Architecture and community'
    const link = `- [${title}](${path})`
    groups[group].push(description ? `${link}: ${description}` : link)
  }
  return (
    [
      '# Next.js',
      '> Search the titles, descriptions, and filenames for this version of Next.js. Open a page using its path relative to this index.',
      ...Object.entries(groups)
        .filter(([, links]) => links.length)
        .map(([name, links]) => '## ' + name + '\n\n' + links.join('\n')),
    ].join('\n\n') + '\n'
  )
}

module.exports = { docIndexEntry, renderDocIndex }
