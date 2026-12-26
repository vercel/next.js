// Code generated from table.json by generate.cjs. DO NOT EDIT.
export const tableVersion =
  'b764060fca7ed048fc42c15ccbbe23355617198e2b7096af0188f1183173885f'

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
  readonly files: ReadonlyArray<Folder>
}

export type Direct = {
  readonly stripRequestHeaders: ReadonlyArray<string>
  readonly stripRequestHeaderPrefixes: ReadonlyArray<string>
}

export type Route = {
  readonly path: ReadonlyArray<Segment>
  readonly go?: string
}

export type Folder = {
  readonly root: string
  readonly cacheControl: string
  readonly entries: Readonly<Record<string, Asset>>
}

export type Asset = {
  readonly name: string
  readonly contentType: string
  readonly lastModified: string
  readonly etag?: string
  readonly compressible: boolean
}

export function writeTable(table: Table) {
  return { ...table, contract: { version: tableVersion } } as const
}
