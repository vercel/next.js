export interface Queue<TValue, THandle> {
  remove(itemId: THandle): boolean
  push(value: TValue): THandle
  takeNext(): TValue | null
  clear(): void
}
