export type RetentionGate = {
  ref: WeakRef<ArrayBuffer>
  release: () => void
  promise: Promise<void>
}

const g = globalThis as typeof globalThis & {
  __streamRetentionGates?: Map<string, RetentionGate>
}

export function getRetentionGates(): Map<string, RetentionGate> {
  if (!g.__streamRetentionGates) {
    g.__streamRetentionGates = new Map()
  }
  return g.__streamRetentionGates
}
