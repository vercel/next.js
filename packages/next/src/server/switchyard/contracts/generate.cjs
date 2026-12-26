// Writes the types of what Node sends Switchyard, for both sides, from
// table.json (the route table) and workers.json (route.go workers that start
// and stop). Run it after changing one:
//   node packages/next/src/server/switchyard/contracts/generate.cjs
//
// A field is a type, or [type, what it means]. "field?" is optional, "=text" is
// always that text, and "//" says what a record is.
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const read = (name) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, `${name}.json`), 'utf8'))
const table = read('table')
const workers = read('workers')

function fieldsOf(record) {
  return Object.entries(record)
    .filter(([key]) => key !== '//')
    .map(([key, value]) => {
      const [type, meaning] = [value].flat()
      return { key, type, meaning }
    })
}

// A version changes with every change of a field, its type, or its name, and
// not with their order. It doesn't cover a change of meaning alone, or of the
// forms written by hand (Segment, the table with a reason, and the message
// around the table): give such a field a new name.
function versionOf(records) {
  const shape = Object.entries(records).map(([name, record]) => [
    name,
    fieldsOf(record)
      .map(({ key, type }) => [key, type])
      .sort(),
  ])
  return createHash('sha256').update(JSON.stringify(shape.sort())).digest('hex')
}
// A binary built from other definitions refuses the table, and every request
// goes to Node. This covers the worker messages too: Node sends the table
// first, and Switchyard uses no worker without one.
const tableVersion = versionOf({ ...table, ...workers })

// Each type as [TypeScript, Go]. Segment is written by hand, below for
// TypeScript and in reader.go for Go.
const types = {
  string: ['string', 'string'],
  bool: ['boolean', 'bool'],
  int: ['number', 'int'],
  Segment: ['Segment', 'Segment'],
}
for (const name of Object.keys(table)) types[name] = [name, name]

function typeOf(type) {
  if (type.startsWith('=')) return [`'${type.slice('='.length)}'`]
  if (type.startsWith('[]')) {
    const [ts, go] = typeOf(type.slice('[]'.length))
    return [`ReadonlyArray<${ts}>`, `[]${go}`]
  }
  if (type.startsWith('[string]')) {
    const [ts, go] = typeOf(type.slice('[string]'.length))
    return [`Readonly<Record<string, ${ts}>>`, `map[string]${go}`]
  }
  if (!types[type]) throw new Error(`Unknown type ${type}`)
  return types[type]
}

const banner = (name) =>
  `// Code generated from ${name}.json by generate.cjs. DO NOT EDIT.`

function typescript(records) {
  const definitions = Object.entries(records).map(([name, record]) => {
    const fields = fieldsOf(record).map(({ key, type, meaning }) => {
      const line = `  readonly ${key}: ${typeOf(type)[0]}`
      const comment = meaning ? `  /** ${meaning} */\n` : ''
      return `${comment}${line.length > 80 ? `  // prettier-ignore\n${line}` : line}`
    })
    const comment = record['//'] ? `/** ${record['//']} */\n` : ''
    return `${comment}export type ${name} = {\n${fields.join('\n')}\n}`
  })
  return definitions.join('\n\n')
}

function tableTypescript() {
  return `${banner('table')}
export const tableVersion =
  '${tableVersion}'

export type Table = { readonly reason: string } | Enabled

export type Segment =
  | string
  | { readonly param: string }
  | { readonly rest: string; readonly min: 0 | 1 }

${typescript(table)}

export function writeTable(table: Table) {
  return { ...table, contract: { version: tableVersion } } as const
}
`
}

function go(records) {
  const definitions = Object.entries(records).map(([name, record]) => {
    const fields = []
    const constants = []
    for (const { key, type, meaning } of fieldsOf(record)) {
      const id = key.replace('?', '')
      const goName = `${id[0].toUpperCase()}${id.slice(1)}`
      if (type.startsWith('=')) {
        constants.push(`const ${name}${goName} = "${type.slice('='.length)}"`)
        continue
      }
      if (meaning) fields.push(`// ${meaning}`)
      fields.push(`${goName} ${typeOf(type)[1]} \`json:"${id}"\``)
    }
    // Go has one type for both forms of the table.
    if (name === 'Enabled') fields.unshift('Reason string `json:"reason"`')
    const comment = record['//'] ? `// ${record['//']}\n` : ''
    return [
      `${comment}type ${name === 'Enabled' ? 'Table' : name} struct {\n${fields.join('\n')}\n}`,
      ...constants,
    ].join('\n\n')
  })
  return definitions.join('\n\n')
}

function gofmt(source) {
  const goRoot = execFileSync(
    process.env.TURBOPACK_GO || 'go',
    ['env', 'GOROOT'],
    { encoding: 'utf8' }
  ).trim()
  return execFileSync(path.join(goRoot, 'bin', 'gofmt'), {
    input: source,
    encoding: 'utf8',
  })
}

// check: fail when a file is out of date instead of writing it. withGo: also
// the Go files, which need a Go toolchain.
function generate(check, withGo) {
  const outputs = {
    'table.generated.ts': tableTypescript(),
    'workers.generated.ts': `${banner('workers')}\n${typescript(workers)}\n`,
  }
  if (withGo) {
    outputs['table_generated.go'] = gofmt(
      `${banner('table')}\npackage contracts\n\nconst TableVersion = "${tableVersion}"\n\n${go(table)}\n`
    )
    outputs['workers_generated.go'] = gofmt(
      `${banner('workers')}\npackage contracts\n\n${go(workers)}\n`
    )
  }
  for (const [file, content] of Object.entries(outputs)) {
    const target = path.join(__dirname, file)
    if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === content)
      continue
    if (check) {
      throw new Error(
        `${file} is out of date. Run node ${path.relative(process.cwd(), __filename)}`
      )
    }
    fs.writeFileSync(target, content)
  }
}

module.exports = generate
if (require.main === module) generate(process.argv.includes('--check'), true)
