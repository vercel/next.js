// `#engine-config`: the engine's host config, in the sense of React's
// `ReactFiberConfig`. This is the only view of the forks
// (`engine-config.<engine>.ts`) renderer code has, and what it's typed against.
// Renderer code imports the alias, never a fork by path; the precompile resolves it
// to one fork per bundle type, and fails to link if that fork lacks an export
// renderer code imports.

// Reports an error the render threw.
export function logError(error: unknown): void
