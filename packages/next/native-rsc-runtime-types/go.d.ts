// this file is conditionally added/removed to next-env.d.ts
// if the native RSC runtime (experimental.nativeRscRuntime) is enabled

// Go packages, imported by pages on the native RSC runtime. Importing any `.go` file of a
// package imports the package, with one export per exported Go function. Their types
// aren't generated yet, so every import is `any`.
declare module '*.go'
