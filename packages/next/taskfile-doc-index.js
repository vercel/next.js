const { load, JSON_SCHEMA } = require('js-yaml')

function docIndexEntry(file, source) {
  const path = file.replaceAll('\\', '/').replace(/\.mdx$/, '.md')
  const yaml = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  const data = yaml ? load(yaml[1], { schema: JSON_SCHEMA }) : null
  if (String(data?.version).trim().toLowerCase() === 'draft') return null
  const title = String(data?.title || path.split('/').at(-1))
    .replace(/\s+/g, ' ')
    .replace(/[\\[\]]/g, '\\$&')
  return { path, title }
}

function renderDocIndex(entries) {
  const groups = {
    'App Router': [],
    'Pages Router': [],
    'Architecture and community': [],
    'Errors and warnings': [],
  }
  for (const { path, title } of entries
    .filter(Boolean)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const group = /^(?:\d+-)?app\//.test(path)
      ? 'App Router'
      : /^(?:\d+-)?pages\//.test(path)
        ? 'Pages Router'
        : path.startsWith('messages/')
          ? 'Errors and warnings'
          : 'Architecture and community'
    groups[group].push(`- [${title}](${path})`)
  }
  return (
    [
      '# Next.js',
      '> Documentation for this installed version of Next.js. Search by page title or filename and open the path relative to this index.',
      ...Object.entries(groups)
        .filter(([, links]) => links.length)
        .map(([name, links]) => '## ' + name + '\n\n' + links.join('\n')),
    ].join('\n\n') + '\n'
  )
}

module.exports = { docIndexEntry, renderDocIndex }
