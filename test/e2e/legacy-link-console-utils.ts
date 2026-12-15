import { nextTestSetup } from 'e2e-utils'

export function setupConsole(files: string) {
  const app = nextTestSetup({
    files,
  })
  let previousOutputIndex = 0

  beforeEach(() => {
    previousOutputIndex = app.next.cliOutput.length
  })

  function newConsoleOutput() {
    return app.next.cliOutput.slice(previousOutputIndex)
  }

  return { ...app, newConsoleOutput }
}

export function getContentBetween({
  input,
  startContent,
  endContent,
}: {
  input: string
  startContent?: string
  endContent?: string
}): string {
  const lines = input.split('\n')

  const startIdx = startContent
    ? lines.findIndex((line) => line.includes(startContent))
    : -1

  const endIdx = endContent
    ? lines.findIndex((line) => line.includes(endContent))
    : -1

  if (startContent && startIdx < 0) return ''
  if (endContent && endIdx >= 0 && endIdx <= startIdx) return ''

  const sliceStart = startIdx >= 0 ? startIdx + 1 : 0
  const sliceEnd = endIdx > sliceStart ? endIdx : undefined

  return lines.slice(sliceStart, sliceEnd).join('\n')
}
