// Code generated from table.json by generate.cjs. DO NOT EDIT.
export const tableVersion =
  '17001d4fcff5ae7eea6ad5b9b2f108ada01aef136f8303916184f8d0057ccab4'

export type Table = { readonly reason: string } | Enabled

export type Segment =
  | string
  | { readonly param: string }
  | { readonly rest: string; readonly min: 0 | 1 }

export type Enabled = {
  readonly basePath: string
  readonly maxHeaderBytes: number
  readonly compress: boolean
  readonly nodePrefixes: ReadonlyArray<string>
  readonly nodeRequestHeaders: ReadonlyArray<string>
  readonly nodeExact: ReadonlyArray<string>
  readonly goExact: Readonly<Record<string, string>>
  readonly dynamic: ReadonlyArray<Route>
  readonly direct: Direct
}

export type Direct = {
  readonly stripRequestHeaders: ReadonlyArray<string>
  readonly stripRequestHeaderPrefixes: ReadonlyArray<string>
}

export type Route = {
  readonly path: ReadonlyArray<Segment>
  readonly go?: string
}

export function writeTable(table: Table) {
  return { ...table, contract: { version: tableVersion } } as const
}
