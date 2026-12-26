// Writes the route table's types for Node and Switchyard from table.json. Run
// it after changing table.json:
//   node packages/next/src/server/switchyard/contracts/generate.cjs
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const records = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'table.json'), 'utf8')
)

// The version changes with every change of a field, its type, or its name, and
// not with their order. A binary from another build then refuses the table. It
// doesn't cover a change of meaning alone, or of the forms written by hand
// (Segment, and the table with a reason): give such a field a new name.
const keys = [records, ...Object.values(records)].flatMap(Object.keys)
const version = createHash('sha256')
  .update(JSON.stringify(records, [...new Set(keys)].sort()))
  .digest('hex')

// Each type as [TypeScript, Go]. Segment is written by hand, below for
// TypeScript and in reader.go for Go.
const types = {
  string: ['string', 'string'],
  bool: ['boolean', 'bool'],
  int: ['number', 'int'],
  Segment: ['Segment', 'Segment'],
}
for (const name of Object.keys(records)) types[name] = [name, name]

function typeOf(type) {
  if (type.startsWith('[]')) {
    const [ts, go] = typeOf(type.slice('[]'.length))
    return [`ReadonlyArray<${ts}>`, `[]${go}`]
  }
  if (type.startsWith('[string]')) {
    const [ts, go] = typeOf(type.slice('[string]'.length))
    return [`Readonly<Record<string, ${ts}>>`, `map[string]${go}`]
  }
  if (!types[type]) throw new Error(`Unknown type ${type} in table.json`)
  return types[type]
}

const banner = '// Code generated from table.json by generate.cjs. DO NOT EDIT.'

function typescript() {
  const definitions = Object.entries(records).map(([name, record]) => {
    const fields = Object.entries(record).map(([key, type]) => {
      const line = `  readonly ${key}: ${typeOf(type)[0]}`
      return line.length > 80 ? `  // prettier-ignore\n${line}` : line
    })
    return `export type ${name} = {\n${fields.join('\n')}\n}`
  })
  return `${banner}
export const tableVersion =
  '${version}'

export type Table = { readonly reason: string } | Enabled

export type Segment =
  | string
  | { readonly param: string }
  | { readonly rest: string; readonly min: 0 | 1 }

${definitions.join('\n\n')}

export function writeTable(table: Table) {
  return { ...table, contract: { version: tableVersion } } as const
}
`
}

function go() {
  const definitions = Object.entries(records).map(([name, record]) => {
    const fields = Object.entries(record).map(([key, type]) => {
      const id = key.replace('?', '')
      return `${id[0].toUpperCase()}${id.slice(1)} ${typeOf(type)[1]} \`json:"${id}"\``
    })
    // Go has one type for both forms of the table.
    if (name === 'Enabled') fields.unshift('Reason string `json:"reason"`')
    return `type ${name === 'Enabled' ? 'Table' : name} struct {\n${fields.join('\n')}\n}`
  })
  const goRoot = execFileSync(
    process.env.TURBOPACK_GO || 'go',
    ['env', 'GOROOT'],
    { encoding: 'utf8' }
  ).trim()
  return execFileSync(path.join(goRoot, 'bin', 'gofmt'), {
    input: `${banner}\npackage contracts\n\nconst TableVersion = "${version}"\n\n${definitions.join('\n\n')}\n`,
    encoding: 'utf8',
  })
}

// check: fail when a file is out of date instead of writing it. withGo: also
// the Go file, which needs a Go toolchain.
function generate(check, withGo) {
  const outputs = { 'table.generated.ts': typescript() }
  if (withGo) outputs['table_generated.go'] = go()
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
