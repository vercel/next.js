/** A frame of a compiled file, as React records it. */
export type Frame = {
  methodName: string
  file: string
  line1: number
  column1: number
}

/**
 * The frames in the application's own code, in the files as they were written.
 * The dev server maps them, as it does for the error overlay.
 */
export async function ownFrames(
  frames: Frame[],
  devServerUrl: URL,
  isServer: boolean
): Promise<{ file: string; line: number | null }[]> {
  if (frames.length === 0) return []
  try {
    const response = await fetch(
      new URL('/__nextjs_original-stack-frames', devServerUrl),
      {
        method: 'POST',
        body: JSON.stringify({
          frames: frames.map((frame) => ({ ...frame, arguments: [] })),
          isServer,
          isEdgeServer: false,
          isAppDirectory: true,
        }),
        signal: AbortSignal.timeout(5000),
      }
    )
    if (!response.ok) return []
    const mapped: {
      value?: {
        originalStackFrame?: {
          file: string | null
          line1: number | null
          ignored: boolean
        } | null
      }
    }[] = await response.json()
    return mapped.flatMap(({ value }) => {
      const frame = value?.originalStackFrame
      return frame?.file && !frame.ignored
        ? { file: frame.file.replace(/^\.\//, ''), line: frame.line1 }
        : []
    })
  } catch {
    // The names say enough without it.
    return []
  }
}
