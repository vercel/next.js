declare module 'preloadedCatalog/message' {
  export const message: string
}

declare module 'missingCatalog/message' {
  export const message: string
}

declare module 'catalog/alias-message' {
  export const value: string
  export const localValue: string
}

declare module 'stalledCatalog/message' {
  export const message: string
}

declare module 'catalog/component' {
  import { createElement, type ReactElement } from 'react'

  export default function WebpackRemoteComponent(props: {
    createElement: typeof createElement
  }): ReactElement
}

declare module 'catalog/callable' {
  export default function callable(): string
}

declare module 'catalog/object' {
  const value: { value: string }
  export default value
}

declare module 'catalog/live' {
  export let value: string
  export function reset(): void
  export function update(): void
  const defaultValue: string
  export default defaultValue
}

declare module 'catalog/shared-commonjs' {
  export const message: string
}
