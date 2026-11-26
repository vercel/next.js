// The native-imports entry: what the wrapper Turbopack generates for a native import
// (such as a Go package) calls. The wrapper can't import `#engine-native-imports` itself: the
// alias exists only in the precompile.

export { bind } from '../core/native-imports'
