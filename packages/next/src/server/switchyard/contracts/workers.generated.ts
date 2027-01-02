// Code generated from workers.json by generate.cjs. DO NOT EDIT.
/** WorkerReady says that a route.go worker takes requests for a page. */
export type WorkerReady = {
  readonly event: 'worker'
  readonly page: string
  readonly address: string
  /** Says which worker a later WorkerGone is about. */
  readonly token: string
  /** What Switchyard sets on each request to the worker. */
  readonly headers: Readonly<Record<string, string>>
}

/** WorkerGone says that a worker takes no new requests, for any page. */
export type WorkerGone = {
  readonly event: 'gone'
  readonly address: string
  /** Says which worker: a new one can get an old one's address. */
  readonly token: string
}
