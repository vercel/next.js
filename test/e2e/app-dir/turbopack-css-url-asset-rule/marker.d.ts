// The `type: 'asset'` rule in `next.config.ts` exports the asset URL.
declare module '*.css?marker' {
  const url: string
  export default url
}

declare module '*.webp?marker' {
  const url: string
  export default url
}
