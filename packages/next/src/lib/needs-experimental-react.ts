import type { NextConfig } from '../server/config-shared'

// Keep in sync with Turbopack's experimental React switch: file://./../../../../crates/next-core/src/next_config.rs
export function needsExperimentalReactClient(config: NextConfig) {
  const {
    transitionIndicator,
    gestureTransition,
    hydrationChangeEvent,
    externalBrowserRuntime,
  } = config.experimental || {}
  return Boolean(
    transitionIndicator ||
    gestureTransition ||
    hydrationChangeEvent ||
    externalBrowserRuntime
  )
}

// Keep in sync with Turbopack's experimental React switch: file://./../../../../crates/next-core/src/next_config.rs
export function needsExperimentalReact(config: NextConfig) {
  const { blockingSSR, taint } = config.experimental || {}
  return Boolean(blockingSSR || taint || needsExperimentalReactClient(config))
}
