// The `type: 'asset'` rule in `next.config.ts` exports the asset URL.
declare module '*.webp?marker' {
  const url: string
  export default url
}
