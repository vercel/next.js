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

declare module 'shared-class-consumer' {
  export default class SharedClass {
    message: string
    static self(): typeof SharedClass
  }
  export function self(): typeof SharedClass
}

declare module 'shared-object-consumer' {
  const exports: { value: string; default: string }
  export default exports
  export const value: string
  export function self(): typeof exports
}

declare module 'eager-local' {
  export const value: string
}

declare module 'prefix/item' {
  export const value: string
}

declare module 'range-union' {
  export const value: string
}

declare module 'range-hyphen' {
  export const value: string
}

declare module 'range-v1' {
  export const value: string
}

declare module 'factoryCatalog/*' {
  export const message: string
}

declare module 'sameGlobalAvailable/fallback-only' {
  export const message: string
}

declare module 'sameGlobalGuarded/fallback-only' {
  export const message: string
}

declare module 'sameGlobalContinues/fallback-only' {
  export const message: string
}

declare module '__turbopack_remote_4_1/primary-only' {
  export const message: string
}

declare module 'factory-share-getter' {
  export const value: string
}

declare module 'factory-share-factory' {
  export const value: string
}
