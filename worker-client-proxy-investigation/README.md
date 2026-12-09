# Dev validation worker: missing client-reference proxies

Start here for the failure analysis. [Implementation attempts](attempts.md)
compares the archived patches and explains the four-commit review structure.

The worker failure is a missing chunk dependency in the server consumer manifest.
The reference resolves to the correct RSC proxy module ID, but its manifest entry
does not tell React how to load that module. The main thread has already run the
dynamic import that registers the proxy; the worker has not.

## Reproduction and initial observations

The committed [direct-import page](../test/development/app-dir/dev-validation-worker-client-references/app/async-import/page.tsx)
does `await import('./client')` and renders the named `Client` export from the
adjacent [`'use client'` module](../test/development/app-dir/dev-validation-worker-client-references/app/async-import/client.tsx).
The [fixture config](../test/development/app-dir/dev-validation-worker-client-references/next.config.ts)
enables Cache Components and the dev validation worker. Before the fix,
rendering succeeds but validation reports:

```text
Module .../app/async-import/client.tsx [app-rsc] (client reference proxy)
was instantiated ... but the module factory is not available.
```

The browser-cache advice attached to this generic Turbopack error does not explain
the failure in a fresh worker. The useful evidence is the missing module's
`[app-rsc] (client reference proxy)` identity.

With that fixture running on port 3000, the Flight response can be inspected with:

```sh
curl -L -H 'RSC: 1' http://localhost:3000/async-import
```

The relevant Flight import record identifies the client module, its browser
chunks, and the `Client` export. The client module is the expected small component;
this is not evidence that arbitrary Server Component code leaked into the client
bundle. Import records alone do not describe which module a server-side Flight
consumer will instantiate: that depends on its consumer manifest.

Inspect the server's generated
`.next/dev/server/app/async-import/page_client-reference-manifest.js`, including
its server mappings. Browser-facing client chunk metadata alone misses the bug.
The mappings have these roles:

| Mapping            | Target of a client reference                        | Purpose                                                              |
| ------------------ | --------------------------------------------------- | -------------------------------------------------------------------- |
| `clientModules`    | Browser module and browser chunks                   | Serialize references into Flight for the browser                     |
| `ssrModuleMapping` | `[app-ssr]` implementation and server chunks        | Render client components on the server                               |
| `rscModuleMapping` | `[app-rsc] (client reference proxy)` and its chunks | Decode references while retaining their RSC identity for re-encoding |

There are corresponding Edge SSR and RSC mappings. Before this change,
Turbopack emitted an empty chunk list for **every** RSC proxy mapping entry,
including the reproduction's client component. The same code populated
`edgeRscModuleMapping`. This follows directly from the unconditional
`chunks: chunk_tables.chunk_paths([])` in the original manifest builder.

For the missing reference, the significant shape was therefore:

```text
Flight: [browserModuleId, browserChunkPaths, "Client"]
rscModuleMapping[browserModuleId]["*"]:
  id: ".../client.tsx [app-rsc] (client reference proxy)"
  chunks: []
```

These are schematic records; filenames, module IDs, and Flight row numbers vary
with the build. The important distinction is that the browser's chunks do not
contain the RSC proxy factory selected by the server mapping.

## Why the worker needs an RSC proxy

The worker receives the already-rendered Flight data from the main thread. It
loads the route bundle and manifests through `loadComponents`, but it does not
re-render the page's Server Components or replay their dynamic imports.

Validation also does more than SSR. It decodes the transported Flight, traverses
its structure, and re-encodes segments while preserving their render stages. In
`collectSegmentDataForStage` and `deserializeFromChunks`, the consumer manifest
explicitly uses `clientReferenceManifest.rscModuleMapping`. The decoded client
references must retain the identity that React's Flight renderer can serialize
again. A generated proxy supplies that identity without executing the client
component implementation.

The later HTML-rendering path uses `ssrModuleMapping` (or `edgeSSRModuleMapping`)
to resolve the actual client component implementations. Substituting that mapping
for the RSC mapping during re-encoding would change what the decoded values mean.

React's Turbopack Flight client implements the loading contract in three steps:

1. `resolveClientReference` replaces the Flight module ID and chunk list with
   those from the supplied consumer manifest, retaining the export name.
2. `preloadModule` calls `__next_chunk_load__` for the mapped chunks.
3. `requireModule` calls `__next_require__` with the mapped module ID.

With an empty mapped chunk list, step 2 loads nothing. Step 3 can only work if
some earlier operation has registered the proxy factory. The main render's
dynamic import supplies that accidental prerequisite in the main thread, but
not in the worker's separate module registry. Loading the route entry does not
execute dynamic imports inside the page function. This explains both the missing
factory and why it is an RSC proxy even though validation uses transported RSC.

## How the proxy and manifest are produced

1. In the RSC context, `ClientDirectiveTransformer` discovers `'use client'` and
   replaces the module body with a transition-annotated proxy import.
2. `NextEcmascriptClientReferenceTransition` processes the original source in
   client and SSR contexts and constructs an `EcmascriptClientReferenceModule`.
3. That module generates the RSC proxy. Known ESM exports use
   `registerClientReference`; the fallback uses `createClientModuleProxy`.
   Its executable dependencies are the helpers for creating references. Client
   and SSR implementations are connected through isolated graph edges.
4. The client-reference graph collects those reference modules for the route.
   Ordinary client/SSR chunking produces the chunk lists used by the browser and
   SSR mappings. The original RSC proxy followed normal server chunking, so it
   could live behind an async boundary.
5. `ClientReferenceManifest` connects the browser module ID to the SSR module ID
   and the RSC proxy module ID. It previously wrote SSR chunk information but
   left the RSC chunk lists empty.

The missing information belongs at step 5: a consumer manifest must describe the
chunks required to instantiate the module it selects, including dependencies
that are not guaranteed to be available in the consumer's isolate. Empty lists
encode an assumption about prior loading that the validation worker does not
satisfy. Supplying proxy chunks restores React's existing preload/require
contract; it does not require the worker to execute application Server Components.

How to find or group those chunks is a separate bundler design choice. The fix
should apply to Node and Edge mappings and should not encode a dev-only rule,
even though this worker reproduction is specific to development. An Edge worker
reproduction is unavailable because Cache Components excludes Edge.

## Regression coverage

[`dev-validation-worker-client-references`](../test/development/app-dir/dev-validation-worker-client-references/dev-validation-worker-client-references.test.ts)
contains direct and nested dynamic-import variants of the reproduction. Each
case starts a fresh server/worker so compilation or HMR from an earlier case
cannot register its proxy before validation. It asserts the rendered client
content, successful validation using the existing helper, and no error toast.
It deliberately does not assert manifest structure or chunk layout.

## Source references

- [Worker route loading](../packages/next/src/server/dev/dev-validation-worker.ts)
- [Validation decode/re-encode pipeline](../packages/next/src/server/app-render/instant-validation/instant-validation.tsx)
- [SSR Flight consumer](../packages/next/src/server/app-render/use-flight-response.tsx)
- [React's Turbopack resolve/preload/require implementation](../packages/next/src/compiled/react-server-dom-turbopack/cjs/react-server-dom-turbopack-client.node.development.js)
- [Client-reference transition](../crates/next-core/src/next_client_reference/ecmascript_client_reference/ecmascript_client_reference_transition.rs)
- [Generated RSC proxy](../crates/next-core/src/next_client_reference/ecmascript_client_reference/ecmascript_client_reference_module.rs)
- [Client-reference manifest builder](../crates/next-core/src/next_manifests/client_reference_manifest.rs)
