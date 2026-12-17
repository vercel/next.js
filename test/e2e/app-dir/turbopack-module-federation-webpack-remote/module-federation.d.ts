declare module 'local-fallback' {
  export const value: string
}

declare module 'default-shared' {
  export const value: string
}

declare module 'catalog/versions' {
  export function getProviderVersions(): string[]
}

declare module 'shared-value' {
  export const value: string
}

declare module 'remote-shared' {
  export const value: string
}

declare module 'strict-remote-shared' {
  export const value: string
}
