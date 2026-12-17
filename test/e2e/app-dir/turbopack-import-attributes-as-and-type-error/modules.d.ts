declare module '*.jsonlike' {
  const content: { greeting: string }
  export default content
}

declare module '*.txt' {
  const content: string
  export default content
}
