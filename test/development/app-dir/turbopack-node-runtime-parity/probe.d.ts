declare module '*.probe' {
  const result: {
    isMainThread: boolean
    value: string
    resolved?: string
  }
  export default result
}
