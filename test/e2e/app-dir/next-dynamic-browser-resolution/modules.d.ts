declare module 'dual-impl' {
  export const IMPL_MARKER: string
  export default function DualImpl(): import('react').ReactElement
}

declare module 'dual-alias' {
  export const IMPL_MARKER: string
  export default function DualAlias(): import('react').ReactElement
}
