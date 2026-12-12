/// <reference path="../base/runtime-base.ts" />
/// <reference path="./runtime-backend-dom.ts" />

/**
 * Registers the chunk-group bootstrap the host attached to this runtime's own
 * `<script>` tag: a `[otherChunks, runtimeModuleIds]` JSON tuple
 * (`RuntimeParams`) in its `data-turbopack-bootstrap` attribute. This avoids an
 * inline bootstrap script, so no CSP nonce or `'unsafe-inline'` is needed. Does
 * nothing when the attribute is absent.
 *
 * Must run synchronously while the runtime script executes, since
 * `document.currentScript` is only set then. It's set for every classic
 * (non-module) script, including `async` ones, in all browsers the runtime
 * supports, so no `querySelector` fallback is needed.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function registerBootstrapFromScript() {
  if (typeof document === 'undefined') return

  const value = document.currentScript?.dataset.turbopackBootstrap
  if (value === undefined) return

  const params: RuntimeParams = JSON.parse(value)
  BACKEND.registerChunk(undefined, params)
}
