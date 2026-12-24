// Code generated from table.json by generate.cjs. DO NOT EDIT.
export const tableVersion =
  'd4a9eacd1758412062bca8f76168d0db783694989df717f68ad6ed1f5803016f'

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
