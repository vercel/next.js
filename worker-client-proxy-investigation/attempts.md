# Proxy chunk implementation attempts

These are experiments for Turbopack review, not a settled recommendation about
chunking or availability. The [investigation](README.md) explains why the worker
needs loadable RSC proxy references using the committed test fixture.

## Commit organization

The branch has four commits:

1. The investigation and `dev-validation-worker-client-references` regression.
2. These comparison notes and the archived Rust patches.
3. A standalone proxy chunk group per route. This fixes the manifest without
   integrating the group into ordinary Node RSC chunking, so duplicate factories
   are allowed. It does not modify Turbopack core.
4. Reuse that group from the main entry and preserve availability across nested
   lazy compilation. This deduplicates the fixture's proxies but introduces
   broader chunking/cache tradeoffs, including changes to Turbopack core.

Commit 3 is a complete, simpler candidate for the worker fix. Commit 4 is kept
separate so its deduplication strategy can be reviewed or dropped independently.
The final test checks successful validation, not manifest layout or factory counts.

## Archived versions

Every patch is a complete Rust diff against
[`dc649d9368ce0f9318791e4b21304f493fac1fd9`](base-commit.txt), not a patch to apply
on top of the preceding numbered patch. New Rust files are included; Next.js
integration tests and compiled binaries are excluded.

| Patch                                                                  | Approach                                                           | Main tradeoff                                                                           |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| [01: existing groups](patches/01-existing-groups.patch)                | Find proxy chunks through existing server groups                   | Preserves chunk boundaries, but needs graph ancestry machinery and broad chunk lists    |
| [02: group per proxy](patches/02-dedicated-per-proxy.patch)            | Independently chunk each proxy with its helpers                    | Direct lookup, but repeats helpers and duplicates ordinary RSC factories                |
| [03: group per route](patches/03-dedicated-per-route.patch)            | Chunk all the route's proxies together                             | Shares helpers within the group, but still duplicates ordinary RSC factories            |
| [04: integrated route group](patches/04-integrated-deduplicated.patch) | Load that group from the main entry and advertise its availability | Removes duplicate factories in the fixture, but changes availability and loader sharing |

Patches 03 and 04 correspond to the full implementation states after commits 3
and 4 respectively. The last commit contains only the delta between those states.

## Existing-group lookup

An early sketch considered building chunks eagerly and scanning/indexing emitted
factories to locate proxies. It was discarded because it required broad output
construction to answer a per-module dependency question. That sketch was
replaced before the first patch was archived.

Patch 01 instead reuses the results of ordinary entry and async chunk groups. It
retains the preceding utility/layout/action groups, obtains entry chunks with the
normal entry wrapper's inputs, and follows ancestry from a proxy to those groups.
For async boundaries it uses the availability recorded by the actual emitted
loader, so the lookup requests the same chunks as the renderer.

Logical membership is not sufficient to identify physical output: a shared group
can be inlined into a parent without appearing in returned availability. A keyed
shared-parent index handles that case. The search follows shared parents and
async loaders, stops at isolated boundaries, handles cycles, and caches async
steps separately. It does not scan emitted JavaScript.

The manifest lists the entry and async groups on one path to the proxy, including
helpers omitted from async output because the parent already supplies them. For
contexts without async splitting, the entry chunks suffice. Loading these files
registers factories; the entry bootstrap that evaluates the route is excluded.

This avoids relocating proxies or adding initial route-loading work. Its costs
are a generic graph index, a more involved ancestry lookup, and chunk lists that
can include unrelated server factories. Manifest invalidation also follows those
containing chunk lists. No matching output-size or performance measurement was
taken for this version.

## Standalone dedicated groups

Patches 02 and 03 register an isolated logical group for each ECMAScript proxy in
the route's additional graph entries. Chunking starts with empty availability,
making the resulting output independently loadable by a Flight consumer. Client
and SSR implementations are isolated edges and are not included in the proxy
group; the group's executable contents are proxies and their helpers.

Patch 02 chunks each logical key separately. Patch 03 passes all of the route's
keys to a single `chunk_group` call and reuses its chunk list for every RSC mapping
entry. Separate logical keys avoid introducing a route-wide merged client/SSR
group through the proxies' isolated edges. They do not imply one output file per
proxy: the chunk splitter operates over the combined set and may produce several
files for a route.

Both populate Node and Edge mappings in dev and production. Edge includes the
proxy assets in middleware initialization because it cannot load chunks on demand.

The route-group version is the simplest candidate retained in the commit history:
it replaces ancestry lookup with direct group construction and keeps page-specific
proxy availability out of shared layout chunking. Its explicit cost is duplicate
proxy/helper factories in ordinary RSC output. Adding graph roots can also affect
chunk-splitting heuristics and adds graph/chunking work; less code is not evidence
of lower compiler cost.

## Integrating the route group with normal rendering

Patch 04 makes the main RSC entry load the same proxy group listed in the manifest.
Ordinary server chunking knows those modules are available and omits their
factories. Edge passes the group's availability through its action-loader and
entry groups, with proxy files included in the normal entry assets.

For Node, passing the entire route's availability into every shared layout would
make layout tasks depend on descendant pages' proxy sets. Instead the layout chain
advertises framework proxies, each layout's own proxies, and preceding ordinary
groups. The final entry and its async imports can use all the route's proxies.
All proxy files are registered before the route entry is evaluated; the narrower
layout availability only understates what is loaded. This is a cache-key design choice, not a
measured improvement to compilation speed.

That integration initially removed the direct-import duplicate but left a second
factory behind the nested import. The generic async-loader canonicalizer stopped
observing modules at lazy-compilation activation boundaries and filtered out
availability for modules hidden behind them. That is safe for execution, but
permits emitting a factory again even when the parent has supplied it.

The change in `turbopack-core/src/module_graph/chunk_group_info.rs` preserves all
incoming availability when an async loader reaches such a boundary. Fully known
async graphs still use the existing canonicalization. The associated property
test now checks that future, unobserved module-membership tests retain their
answers too. The change is generic; it contains no Next.js or dev-only condition.

This is the part that especially needs Turbopack review. It trades some potential
loader/task sharing between parents with different availability for preserving
deduplication through lazy compilation. The broader integration also loads all
the route's proxy factories up front, including proxies used only by later
imports. Registration does not execute application Server Components or client
implementations, but the extra initial loading and cache implications should be
considered independently of correctness.

## Observed output and verification

Manual inspection used the same direct and nested fixture routes now committed
under `dev-validation-worker-client-references`. The development output contained
11 proxies per route, including framework proxies:

| Variant               | Proxy-group files for `/async-import` | Raw proxy-group bytes | Application proxy factories |
| --------------------- | ------------------------------------- | --------------------- | --------------------------- |
| Per proxy             | 11                                    | 34,577                | 2                           |
| Per route, standalone | 1                                     | 13,797                | 2                           |
| Per route, integrated | 1                                     | 13,797                | 1                           |

The nested route's route-level file was 13,799 bytes. The combined group had 14
module IDs: 11 proxies and three helpers (`app-page/module.compiled.js`, the RSC
React Flight server wrapper, and the external app-page runtime). It did not
contain the page or intermediate Server Component modules. In the final variant,
neither fixture route duplicated any of those 14 factories in its current
entry/async chunk graph. This is not a guarantee of global deduplication across
routes: separate route groups can repeat shared framework proxies.

The byte counts exclude source maps and external runtime files. Loading one
proxy's standalone file cost fewer bytes than loading the full route group, while
the route group was smaller in aggregate. These are fixture observations, not
latency, memory, or compiler-performance benchmarks.

Each archived implementation passed the worker's direct/nested validation checks
and focused Node/Edge dev/production coverage after native/full builds. The final
implementation passed 14 dev and 8 production tests, including the existing nested
lazy-import and chunk-list-collision regressions, plus 33 Rust graph/availability
tests. Focused clippy and formatting passed. Edge coverage exercised rendering,
HMR, and emitted metadata, not an Edge validation worker.

During development, an additional assertion traversed current server chunk
references and counted proxy registrations. It caught the nested duplicate before
the availability change, then passed afterward. Those implementation assertions
and the added Edge manifest-only test were removed for this review branch. The
renamed worker suite was rerun and both behavioral cases passed. Earlier test
counts describe the investigation runs, not the exact tests added by this PR.

## Comparing versions

The commit history is the easiest way to compare the two route-group candidates.
For the other approaches, apply one archived patch to a checkout of the recorded
base, or remove the currently applied full Rust patch before applying another.
For example, from the final implementation with no additional Rust edits:

```sh
git apply --reverse --check worker-client-proxy-investigation/patches/04-integrated-deduplicated.patch
git apply --reverse worker-client-proxy-investigation/patches/04-integrated-deduplicated.patch
git apply --check worker-client-proxy-investigation/patches/01-existing-groups.patch
git apply worker-client-proxy-investigation/patches/01-existing-groups.patch
```

Keep the committed behavioral fixture while switching versions. Rebuild the
native binding before running Next.js tests; changing Rust files does not change
the binary used by an existing server. The archived patches were copied unchanged
from the investigation and checked against the corresponding implementation.

Questions for review: is a dedicated route group the right boundary; is accepting
duplication preferable to the extra availability coupling; can nested lazy imports
retain the needed availability without reducing loader sharing; and what build,
memory, or cache benchmarks should guide that choice?
