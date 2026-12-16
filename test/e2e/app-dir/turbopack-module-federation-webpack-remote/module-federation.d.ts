declare module 'local-fallback' {
  export const value: string
}

declare module 'default-shared' {
  export const value: string
}

declare module 'catalog/versions' {
  export function getProviderVersions(): string[]
}
