// This file is conditionally added to next-env.d.ts when
// experimental.goImports is enabled.

// Go packages imported by App Router Server Components, Server Actions, and
// Route Handlers. Importing any `.go` file of a package imports the whole
// package, with one export per exported Go function. Their types aren't
// generated yet, so every import is `any`.
declare module '*.go'
