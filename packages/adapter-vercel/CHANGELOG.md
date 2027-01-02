# @next-community/adapter-vercel

## 0.1.0-beta.49

### Patch Changes

- [#162](https://github.com/nextjs/adapter-vercel/pull/162) [`c1624f0`](https://github.com/nextjs/adapter-vercel/commit/c1624f0c0a46669260ac7024d8778d7f563edcaf) Thanks [@unstubbable](https://github.com/unstubbable)! - Derive prerender `onMiss` from each output's Next.js `compute` classification

## 0.1.0-beta.48

### Patch Changes

- [#196](https://github.com/nextjs/adapter-vercel/pull/196) [`d2e6839`](https://github.com/nextjs/adapter-vercel/commit/d2e68392dce710e6916af62d4507aa21034ef9a9) Thanks [@jamiboym](https://github.com/jamiboym)! - Remove unused `/index.action` route normalization

## 0.1.0-beta.47

### Patch Changes

- [#189](https://github.com/nextjs/adapter-vercel/pull/189) [`e2d2b13`](https://github.com/nextjs/adapter-vercel/commit/e2d2b132f4915b56e0b80d1c2316d4a6d6ce39ec) Thanks [@mischnic](https://github.com/mischnic)! - Enable the minimalModeOnly capability

- [#192](https://github.com/nextjs/adapter-vercel/pull/192) [`7926e92`](https://github.com/nextjs/adapter-vercel/commit/7926e92913beb532cbf75c7118317a4f02ef6c62) Thanks [@mischnic](https://github.com/mischnic)! - chore: typecheck PrerenderConfig

## 0.1.0-beta.46

### Patch Changes

- [#134](https://github.com/nextjs/adapter-vercel/pull/134) [`0525251`](https://github.com/nextjs/adapter-vercel/commit/052525138fe48a72361d62f192b5101804719bac) Thanks [@andrewimm](https://github.com/andrewimm)! - Reduce filesystem calls when writing static, prerender, and function outputs

- [#188](https://github.com/nextjs/adapter-vercel/pull/188) [`da6bb6a`](https://github.com/nextjs/adapter-vercel/commit/da6bb6a42f887b80a9f7e2a41fb0dead7be67828) Thanks [@styfle](https://github.com/styfle)! - Allow `htmlLimitedBots` regexes up to 5,120 UTF-8 bytes in `afterCacheBypass`.

## 0.1.0-beta.45

### Patch Changes

- [#186](https://github.com/nextjs/adapter-vercel/pull/186) [`5cb6d26`](https://github.com/nextjs/adapter-vercel/commit/5cb6d2640053eafba6c3765f1618e01a4e1c746e) Thanks [@janory](https://github.com/janory)! - Fix builds that failed with "Source and destination must not be the same" when Next.js lists the same output more than once, as it does for the default locale's error pages of an app with i18n

## 0.1.0-beta.44

### Patch Changes

- [#183](https://github.com/nextjs/adapter-vercel/pull/183) [`9f5bd8e`](https://github.com/nextjs/adapter-vercel/commit/9f5bd8efc66b494f57f07e383c3db987a169d07d) Thanks [@janory](https://github.com/janory)! - Hard-link static files and prerender fallbacks into the output directory instead of copying them, so the output stays in the page cache for whatever reads it next

## 0.1.0-beta.43

### Patch Changes

- [#180](https://github.com/nextjs/adapter-vercel/pull/180) [`f8ae737`](https://github.com/nextjs/adapter-vercel/commit/f8ae7375de07a875a83247a465ab2fb58fa5deef) Thanks [@styfle](https://github.com/styfle)! - Warn when an `htmlLimitedBots` regex exceeds the 4,096 UTF-8 byte limit for Vercel's deployment matcher with Cache Components.

## 0.1.0-beta.42

### Patch Changes

- [#177](https://github.com/nextjs/adapter-vercel/pull/177) [`5d2225e`](https://github.com/nextjs/adapter-vercel/commit/5d2225ea10ca7d14a55a1ee0c9b4cd6cf8d40c19) Thanks [@styfle](https://github.com/styfle)! - Remove the build environment opt-in for the HTML-limited bot policy and method-based prerender bypass rules.

- [#175](https://github.com/nextjs/adapter-vercel/pull/175) [`ff6ce82`](https://github.com/nextjs/adapter-vercel/commit/ff6ce8247b6c59937ca1d92977d8fd3b56588ba2) Thanks [@unstubbable](https://github.com/unstubbable)! - Allow `htmlLimitedBots` regexes up to 4,096 UTF-8 bytes in `afterCacheBypass`.

## 0.1.0-beta.41

### Minor Changes

- [#173](https://github.com/nextjs/adapter-vercel/pull/173) [`e192a3e`](https://github.com/nextjs/adapter-vercel/commit/e192a3eca0cbadf2aa477cc18ffb7012151998cf) Thanks [@timneutkens](https://github.com/timneutkens)! - Use version 2 of the hosted Go packager contract, allowing the packager to choose container or executable packaging for each output. Go route handlers become container functions, while `proxy.go` middleware stays executable according to the packager result. Containers use an image handler and optional staged OCI layout; executables include the launcher, user server, and assets. Separate assets on container outputs must be embedded with `go:embed`. Version 1 packagers are no longer supported, and an optional close hook releases build resources.

## 0.1.0-beta.40

### Patch Changes

- [#171](https://github.com/nextjs/adapter-vercel/pull/171) [`1765c7b`](https://github.com/nextjs/adapter-vercel/commit/1765c7bbfc99d8286c1f08bd9d916b27ed8cad69) Thanks [@unstubbable](https://github.com/unstubbable)! - Require `VERCEL_NEXT_ADAPTER_PRERENDER_BYPASS_POLICIES=1` to enable the HTML-limited bot policy and method-based prerender bypass rules.

## 0.1.0-beta.39

### Patch Changes

- [#168](https://github.com/nextjs/adapter-vercel/pull/168) [`72791e8`](https://github.com/nextjs/adapter-vercel/commit/72791e8d15d8e2082b3e9cf22808c3541781154a) Thanks [@unstubbable](https://github.com/unstubbable)! - Declare support for HTML-limited bot prerenders and method-based prerender bypass rules through getCapabilities. Emit the deployment-level bot policy and preserve the bypass conditions supplied by Next.js.

## 0.1.0-beta.38

### Minor Changes

- [#156](https://github.com/nextjs/adapter-vercel/pull/156) [`f3e2954`](https://github.com/nextjs/adapter-vercel/commit/f3e295418d5539613655addb58231e4524465c4d) Thanks [@timneutkens](https://github.com/timneutkens)! - Package native Go proxy middleware using the hosted executable runtime and existing middleware matcher routes.

### Patch Changes

- [#158](https://github.com/nextjs/adapter-vercel/pull/158) [`ae7eda9`](https://github.com/nextjs/adapter-vercel/commit/ae7eda9e8f104ba7e867fda53c1f2ba95dcd1edd) Thanks [@jamiboym](https://github.com/jamiboym)! - Key the hashes of project `.env` files by their `filePathMap` path, so every env file in a function's `.vc-config.json` has a matching `fileHashes` entry when the Next.js app is not at the repository root.

## 0.0.1-beta.37

### Patch Changes

- [#148](https://github.com/nextjs/adapter-vercel/pull/148) [`29732f3`](https://github.com/nextjs/adapter-vercel/commit/29732f309167be1e6b4aeae85a982cd858cc1269) Thanks [@kakadiadarpan](https://github.com/kakadiadarpan)! - Inject default Vercel tracing into Next.js builds that have no instrumentation file. When the build enables it, the adapter points `instrumentationInject` at the wrapper the Vercel builder prepares in `.vercel/otel/` before `next build`. Any failed check skips the inject without failing the build.

## 0.0.1-beta.36

### Patch Changes

- [#151](https://github.com/nextjs/adapter-vercel/pull/151) [`75a230b`](https://github.com/nextjs/adapter-vercel/commit/75a230b21014792e2a438d7ea96a404e86fab455) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Fix basePath apps failing to resolve functions invoked without routing, such as queue trigger callbacks

- [#85](https://github.com/nextjs/adapter-vercel/pull/85) [`3b9b6e1`](https://github.com/nextjs/adapter-vercel/commit/3b9b6e1cc5d357c64ce8450394465558e1081735) Thanks [@mischnic](https://github.com/mischnic)! - Fix assetHash key of the launcher

- [#147](https://github.com/nextjs/adapter-vercel/pull/147) [`d07e100`](https://github.com/nextjs/adapter-vercel/commit/d07e1004c79d50e8322b21983143ad0bf881c2ef) Thanks [@timneutkens](https://github.com/timneutkens)! - Package Go App Router handler outputs as separate executable functions when hosted by a compatible @vercel/next builder. Reuse existing output fields with runtime set to go, preserve Node.js output grouping, and reject unsupported Go output kinds and incompatible architecture overrides. Omit generated internal route-parameter query assignments for Go destinations so handlers parse the supplied pathname directly. Use published Next.js Go output types and discover Go App Router sources independently of legacy Node source detection.

- [#144](https://github.com/nextjs/adapter-vercel/pull/144) [`e1d596e`](https://github.com/nextjs/adapter-vercel/commit/e1d596ed53f6a80334b2b43091f1bdd066b03586) Thanks [@tobiaslins](https://github.com/tobiaslins)! - Load the proxy (middleware) module while the function initializes instead of during the first request.

- [#84](https://github.com/nextjs/adapter-vercel/pull/84) [`a1c108d`](https://github.com/nextjs/adapter-vercel/commit/a1c108dfb7bb0f56e79260879e20f4626f4b87a7) Thanks [@mischnic](https://github.com/mischnic)! - Add missing assetHash for Pages 404

## 0.0.1-beta.35

### Patch Changes

- [#138](https://github.com/nextjs/adapter-vercel/pull/138) [`069914a`](https://github.com/nextjs/adapter-vercel/commit/069914ad63e72b69e9ac2e329fad540c610768ab) Thanks [@mischnic](https://github.com/mischnic)! - Don't throw from the Vercel Toolbar script inside sandboxed iframes

- [#135](https://github.com/nextjs/adapter-vercel/pull/135) [`1528d4d`](https://github.com/nextjs/adapter-vercel/commit/1528d4d8a24e5e2b8d0dc73a9fe5c0cfe1ff7a21) Thanks [@andrewimm](https://github.com/andrewimm)! - Avoid repeated work per function when writing Node.js function outputs

## 0.0.1-beta.34

### Patch Changes

- [#126](https://github.com/nextjs/adapter-vercel/pull/126) [`a478a21`](https://github.com/nextjs/adapter-vercel/commit/a478a21a50b66017825ce4b09d0f39ec71f3cb21) Thanks [@unstubbable](https://github.com/unstubbable)! - Preserve omitted optional catch-all params during prerender bypasses

## 0.0.1-beta.33

### Patch Changes

- [#123](https://github.com/nextjs/adapter-vercel/pull/123) [`0d958f4`](https://github.com/nextjs/adapter-vercel/commit/0d958f4d4a307ca6fadb886dbb9e2ef4c69306c8) Thanks [@jeffsee55](https://github.com/jeffsee55)! - Revert "Sanitize server-action meta route args and stay under the CDN route cap"

- [#125](https://github.com/nextjs/adapter-vercel/pull/125) [`991ec46`](https://github.com/nextjs/adapter-vercel/commit/991ec46e98bf8ba86a54fd048a81177fe53a9ed8) Thanks [@jeffsee55](https://github.com/jeffsee55)! - Revert "Emit server action meta routes for firewall and observability"

## 0.0.1-beta.32

### Patch Changes

- [#120](https://github.com/nextjs/adapter-vercel/pull/120) [`88201bb`](https://github.com/nextjs/adapter-vercel/commit/88201bb4296c6e0b6ef0ca1513746199a9d7afec) Thanks [@jeffsee55](https://github.com/jeffsee55)! - Percent-encode server-action meta route transform args that sit outside the API charset, and drop extra action meta routes so the CDN table stays under 2048. ASCII names are unchanged; non-action routes are never dropped.

## 0.0.1-beta.31

### Patch Changes

- [#118](https://github.com/nextjs/adapter-vercel/pull/118) [`14569f8`](https://github.com/nextjs/adapter-vercel/commit/14569f80e74b70c1af98728ef520b5ad36203e31) Thanks [@unstubbable](https://github.com/unstubbable)! - Preserve error responses from prerendered routes

## 0.0.1-beta.30

### Patch Changes

- [#117](https://github.com/nextjs/adapter-vercel/pull/117) [`dd3428f`](https://github.com/nextjs/adapter-vercel/commit/dd3428f08213d66c26672431c1930472c4e01120) Thanks [@kakadiadarpan](https://github.com/kakadiadarpan)! - Prevent duplicate fetch spans by preserving the automatic fetch instrumentation opt-out when OpenTelemetry is detected during the build.

- [#113](https://github.com/nextjs/adapter-vercel/pull/113) [`87bc795`](https://github.com/nextjs/adapter-vercel/commit/87bc795c2263be7d91aa9923a323729b0a1c92f4) Thanks [@kldavis4](https://github.com/kldavis4)! - Emit server action meta routes so Firewall `server_action` rules and the `serverActionName` observability field work on adapter-built deployments. Each entry in `server-reference-manifest.json` produces a route matching the `next-action` request header that appends `x-server-action-name: <filename>#<exportedName>`, following the classic `@vercel/next` builder's `getServerActionMetaRoutes` behavior — except that any `$$RSC_SERVER_ACTION_*` exported name maps to `anonymous_fn` (the classic builder only renamed `$$RSC_SERVER_ACTION_0`), and ids duplicated across the node and edge manifests emit a single route.

- [#116](https://github.com/nextjs/adapter-vercel/pull/116) [`c9d0e1c`](https://github.com/nextjs/adapter-vercel/commit/c9d0e1cd5d4261b1cd850e7ce6577aeaef29bd8f) Thanks [@mischnic](https://github.com/mischnic)! - Limit Turbopack read concurrency to 4

## 0.0.1-beta.29

### Patch Changes

- [#109](https://github.com/nextjs/adapter-vercel/pull/109) [`1ce60ee`](https://github.com/nextjs/adapter-vercel/commit/1ce60eefe6af1060b0464ffec94c690e777aa866) Thanks [@devjiwonchoi](https://github.com/devjiwonchoi)! - Revert "Do not fall back to URL when manifest unmatched (#88)"

- [#107](https://github.com/nextjs/adapter-vercel/pull/107) [`c7ff79d`](https://github.com/nextjs/adapter-vercel/commit/c7ff79d46ae217be17d56afdbeb66162dac7a59f) Thanks [@lubakravche](https://github.com/lubakravche)! - Emit `initialMetadata` on prerender configs. The group's primary output carries
  `initialMetadata: { compute, htmlSize? }` copied verbatim from the Next.js
  prerender taxonomy; sibling RSC/data/segment outputs and builds from older
  Next.js versions omit the property, and `htmlSize` is absent when there is no
  HTML shell to measure (route handlers, Pages Router) while `0` is a real size.
  The values describe the deployment as it was built — revalidation can change a
  route's behavior over the deployment's lifetime.

## 0.0.1-beta.28

### Patch Changes

- [#88](https://github.com/nextjs/adapter-vercel/pull/88) [`7785ac3`](https://github.com/nextjs/adapter-vercel/commit/7785ac3b8bc78aab91a3b52c054f29eba0ff7362) Thanks [@devjiwonchoi](https://github.com/devjiwonchoi)! - Return 404 before loading a request path that does not match a bundled route.

## 0.0.1-beta.27

### Patch Changes

- [#100](https://github.com/nextjs/adapter-vercel/pull/100) [`a1a3083`](https://github.com/nextjs/adapter-vercel/commit/a1a30834de3e1d1d7a05dc22227234ba12fb6a8c) Thanks [@unstubbable](https://github.com/unstubbable)! - Declare the postponed state length of a partially prerendered output in bytes

## 0.0.1-beta.26

### Patch Changes

- [#101](https://github.com/nextjs/adapter-vercel/pull/101) [`15edb66`](https://github.com/nextjs/adapter-vercel/commit/15edb66f9e02363a9520e7386ab01d16297fb4ee) Thanks [@ztanner](https://github.com/ztanner)! - Revert "Fix i18n routing for API paths"- #101

## 0.0.1-beta.25

### Patch Changes

- [#95](https://github.com/nextjs/adapter-vercel/pull/95) [`4719a17`](https://github.com/nextjs/adapter-vercel/commit/4719a175becb3781e988ace86478f17415b590b5) Thanks [@nsidnev](https://github.com/nsidnev)! - Assign `deploymentId` from `VERCEL_DEPLOYMENT_ID` in `modifyConfig` and to `process.env.NEXT_DEPLOYMENT_ID` when Skew Protection is enabled and the platform did not inject `NEXT_DEPLOYMENT_ID` (e.g. services deployments).

- [#81](https://github.com/nextjs/adapter-vercel/pull/81) [`6ac41c9`](https://github.com/nextjs/adapter-vercel/commit/6ac41c9f0ae12a073ccce92252c1dc3cf8bd5ab5) Thanks [@timneutkens](https://github.com/timneutkens)! - Prevent i18n routing from adding or removing locale prefixes for API routes.

## 0.0.1-beta.24

### Patch Changes

- [#73](https://github.com/nextjs/adapter-vercel/pull/73) [`4a360d7`](https://github.com/nextjs/adapter-vercel/commit/4a360d7eab46e5c1ff6a115b29d89f9419e7a479) Thanks [@mischnic](https://github.com/mischnic)! - Fix lint warnings and improve typecoverage

- [#76](https://github.com/nextjs/adapter-vercel/pull/76) [`31618ec`](https://github.com/nextjs/adapter-vercel/commit/31618ec7c4c5ba1ab0220d363454242c005d3717) Thanks [@mischnic](https://github.com/mischnic)! - Remove peerDependency on next

- [#77](https://github.com/nextjs/adapter-vercel/pull/77) [`a9ed91f`](https://github.com/nextjs/adapter-vercel/commit/a9ed91f694059f46b3bf33bdaa434cf3c0569dfb) Thanks [@mischnic](https://github.com/mischnic)! - Fix usesSrcDirectory regression

## 0.0.1-beta.23

### Patch Changes

- [#72](https://github.com/nextjs/adapter-vercel/pull/72) [`0632be8`](https://github.com/nextjs/adapter-vercel/commit/0632be8bac10a1b52fd3b74af78e39cb347c3c4b) Thanks [@mischnic](https://github.com/mischnic)! - Fix usesSrcDirectory caching

- [#69](https://github.com/nextjs/adapter-vercel/pull/69) [`0873c41`](https://github.com/nextjs/adapter-vercel/commit/0873c418264cf1d424facf5416f1a068ce34f599) Thanks [@andrewimm](https://github.com/andrewimm)! - Fix output type tracking for API routes

- [#70](https://github.com/nextjs/adapter-vercel/pull/70) [`6a2df2a`](https://github.com/nextjs/adapter-vercel/commit/6a2df2a2b301b9e37d45bd9702fe42f013eeb26a) Thanks [@mischnic](https://github.com/mischnic)! - Allow overriding supportsImmutableAssets from infra

## 0.0.1-beta.22

### Patch Changes

- [#66](https://github.com/nextjs/adapter-vercel/pull/66) [`74e1c0c`](https://github.com/nextjs/adapter-vercel/commit/74e1c0c8357d31da2bc792833098cf89f7120689) Thanks [@mischnic](https://github.com/mischnic)! - ctx.projectDir might be undefined on older versions

## 0.0.1-beta.21

### Patch Changes

- [#24](https://github.com/nextjs/adapter-vercel/pull/24) [`d7dd58d`](https://github.com/nextjs/adapter-vercel/commit/d7dd58d3747aa155bf5381a8ad055766db73b456) Thanks [@mischnic](https://github.com/mischnic)! - Include fileHashes for function files

- [#65](https://github.com/nextjs/adapter-vercel/pull/65) [`54b2026`](https://github.com/nextjs/adapter-vercel/commit/54b202610df9b611433d3a104f67c6627db68ac0) Thanks [@mischnic](https://github.com/mischnic)! - Pass through vercel-toolbar to instrumentationClientInject

## 0.0.1-beta.20

### Patch Changes

- [#60](https://github.com/nextjs/adapter-vercel/pull/60) [`c727b5e`](https://github.com/nextjs/adapter-vercel/commit/c727b5e38c483bf24afff31cfa7959fbb0e640ef) Thanks [@ijjk](https://github.com/ijjk)! - Ignore example environment variables

## 0.0.1-beta.19

### Patch Changes

- [#52](https://github.com/nextjs/adapter-vercel/pull/52) [`60d936f`](https://github.com/nextjs/adapter-vercel/commit/60d936fe443ec55beec224db5d2e5a1ef9aa4012) Thanks [@ijjk](https://github.com/ijjk)! - Preserve `maxDuration` from `vercel.json` in generated node function config.

## 0.0.1-beta.18

### Patch Changes

- [`eaa7309`](https://github.com/nextjs/adapter-vercel/commit/eaa7309d106e0410bc7b27471f09e43d3428ecd7) Thanks [@ijjk](https://github.com/ijjk)! - Support VERCEL_IMMUTABLE_STATIC_FILES_ENABLED and VERCEL_HASH_SALT

## 0.0.1-beta.17

### Patch Changes

- [#48](https://github.com/nextjs/adapter-vercel/pull/48) [`2dc4ff5`](https://github.com/nextjs/adapter-vercel/commit/2dc4ff54d4bb4c43f9839b036c2ab8b8daef227a) Thanks [@ijjk](https://github.com/ijjk)! - Normalize `x-nextjs-data` headers by removing them on non-`/_next/data` requests before route resolution.

## 0.0.1-beta.16

### Patch Changes

- [#46](https://github.com/nextjs/adapter-vercel/pull/46) [`99a684d`](https://github.com/nextjs/adapter-vercel/commit/99a684dd678418b9e9b870a1fb90d03938663709) Thanks [@ijjk](https://github.com/ijjk)! - Handle .env files in node output path

## 0.0.1-beta.15

### Patch Changes

- [#44](https://github.com/nextjs/adapter-vercel/pull/44) [`bf92584`](https://github.com/nextjs/adapter-vercel/commit/bf9258497bc69d6ba9a966b33d09d8e05e50c095) Thanks [@ijjk](https://github.com/ijjk)! - fix(adapter): pass vercel config into getNodeVersion

## 0.0.1-beta.14

### Patch Changes

- [#41](https://github.com/nextjs/adapter-vercel/pull/41) [`50a522a`](https://github.com/nextjs/adapter-vercel/commit/50a522ae3f75849faedc57ed4443e3ce9e96b028) Thanks [@ijjk](https://github.com/ijjk)! - Normalize regions for edge outputs

## 0.0.1-beta.13

### Patch Changes

- [#39](https://github.com/nextjs/adapter-vercel/pull/39) [`1b25751`](https://github.com/nextjs/adapter-vercel/commit/1b25751f6a61e6533a99f776c7016e8e0cea2d8d) Thanks [@ijjk](https://github.com/ijjk)! - Update `@vercel/build-utils` to `13.6.2` and include `partialFallback` in prerender config output.

## 0.0.1-beta.12

### Patch Changes

- [#37](https://github.com/nextjs/adapter-vercel/pull/37) [`610e7c2`](https://github.com/nextjs/adapter-vercel/commit/610e7c2ddb98abbcbb4bc688b822d3afc5a48810) Thanks [@ijjk](https://github.com/ijjk)! - Fix lambda typing and payloads field

## 0.0.1-beta.11

### Patch Changes

- [#35](https://github.com/nextjs/adapter-vercel/pull/35) [`3329c8f`](https://github.com/nextjs/adapter-vercel/commit/3329c8f15764cbe0e35c1e8ea306d64563355abc) Thanks [@ijjk](https://github.com/ijjk)! - Ensure supportsMultiPayload field set

## 0.0.1-beta.10

### Patch Changes

- [#33](https://github.com/nextjs/adapter-vercel/pull/33) [`38a9bb5`](https://github.com/nextjs/adapter-vercel/commit/38a9bb541ae174254773a2c9a8e7317ce52a118a) Thanks [@ijjk](https://github.com/ijjk)! - Fix initURL including empty query

## 0.0.1-beta.9

### Patch Changes

- [#32](https://github.com/nextjs/adapter-vercel/pull/32) [`3c0b285`](https://github.com/nextjs/adapter-vercel/commit/3c0b2851058581214f8a513210bda7eaafd1afc9) Thanks [@ijjk](https://github.com/ijjk)! - Remove debug logs

- [#30](https://github.com/nextjs/adapter-vercel/pull/30) [`1917018`](https://github.com/nextjs/adapter-vercel/commit/1917018dc9473fd306b4504b265d383f710f40b4) Thanks [@ijjk](https://github.com/ijjk)! - Make sure initURL is absolute

## 0.0.1-beta.8

### Patch Changes

- [#28](https://github.com/nextjs/adapter-vercel/pull/28) [`798e7df`](https://github.com/nextjs/adapter-vercel/commit/798e7df93112b99452d2ed2f7b5cf64f13d1e799) Thanks [@ijjk](https://github.com/ijjk)! - Ensure initURL is initialized

## 0.0.1-beta.7

### Patch Changes

- [#26](https://github.com/nextjs/adapter-vercel/pull/26) [`1ed977f`](https://github.com/nextjs/adapter-vercel/commit/1ed977f778bce54eda866d6383bd763d86e58401) Thanks [@ijjk](https://github.com/ijjk)! - adapter: apply generated step/workflow config overrides

## 0.0.1-beta.6

### Patch Changes

- [#22](https://github.com/nextjs/adapter-vercel/pull/22) [`42146f3`](https://github.com/nextjs/adapter-vercel/commit/42146f3d0e283b20eb7c349f3741f7b893816230) Thanks [@ijjk](https://github.com/ijjk)! - Fix edge middleware entry name

## 0.0.1-beta.5

### Patch Changes

- [#20](https://github.com/nextjs/adapter-vercel/pull/20) [`68a7427`](https://github.com/nextjs/adapter-vercel/commit/68a74276f1d47951d5b5f19125ea65b6fe269c97) Thanks [@mischnic](https://github.com/mischnic)! - Strip routes-manifest.json for determinism more

## 0.0.1-beta.4

### Patch Changes

- [#17](https://github.com/nextjs/adapter-vercel/pull/17) [`98bc1a3`](https://github.com/nextjs/adapter-vercel/commit/98bc1a33abe9ae41d30c20c0bbecf8380a94432b) Thanks [@mischnic](https://github.com/mischnic)! - Strip routes-manifest.json for determinism

- [#18](https://github.com/nextjs/adapter-vercel/pull/18) [`fbd123b`](https://github.com/nextjs/adapter-vercel/commit/fbd123b897df6249b0cc4432c75d8408b9b00d23) Thanks [@mischnic](https://github.com/mischnic)! - Fix build to make flattenSourceMap work

## 0.0.1-beta.3

### Patch Changes

- [#15](https://github.com/nextjs/adapter-vercel/pull/15) [`40d87c2`](https://github.com/nextjs/adapter-vercel/commit/40d87c216cdcf4d9bb78bff77541a9500550ab59) Thanks [@ijjk](https://github.com/ijjk)! - Leverage setup-node-env instead of internal paths

## 0.0.1-beta.2

### Patch Changes

- [#13](https://github.com/nextjs/adapter-vercel/pull/13) [`77a2f24`](https://github.com/nextjs/adapter-vercel/commit/77a2f24b6888d8d08ea797787407f3c8fa7d073e) Thanks [@ijjk](https://github.com/ijjk)! - Update edge function limit

## 0.0.1-beta.1

### Patch Changes

- [#11](https://github.com/nextjs/adapter-vercel/pull/11) [`92f63c3`](https://github.com/nextjs/adapter-vercel/commit/92f63c33a59ce05e57846bd189ecbe32ae925b6d) Thanks [@ijjk](https://github.com/ijjk)! - Apply fixes for handler interface and resume

## 0.0.1-beta.0

### Patch Changes

- [`1c3641d`](https://github.com/nextjs/adapter-vercel/commit/1c3641df779ea2e52f76b9a1d2655809df7f4f44) Thanks [@ijjk](https://github.com/ijjk)! - Trigger release
