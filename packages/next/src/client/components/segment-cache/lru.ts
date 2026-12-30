import { deleteMapEntry } from './cache-map'
import type { UnknownMapEntry } from './cache-map'

let head: UnknownMapEntry | null = null
let lruSize = 0
const maxLruSize = 50 * 1024 * 1024 // 50 MB

let scheduleCleanup: (() => void) | null = null

export function setLruCleanupScheduler(fn: () => void): void {
  scheduleCleanup = fn
}

export function lruPut(node: UnknownMapEntry) {
  if (head === node) return

  const { prev, next } = node
  if (next === null || prev === null) {
    lruSize += node.size
    if (lruSize > maxLruSize) scheduleCleanup?.()
  } else {
    prev.next = next
    next.prev = prev
  }

  if (head === null) {
    node.prev = node.next = node
  } else {
    const tail = head.prev
    node.prev = tail
    if (tail !== null) tail.next = node
    node.next = head
    head.prev = node
  }
  head = node
}

export function updateLruSize(node: UnknownMapEntry, newNodeSize: number) {
  const diff = newNodeSize - node.size
  node.size = newNodeSize
  if (node.next !== null) {
    lruSize += diff
    if (lruSize > maxLruSize) scheduleCleanup?.()
  }
}

export function deleteFromLru(deleted: UnknownMapEntry) {
  const { prev, next } = deleted
  if (next === null || prev === null) return

  lruSize -= deleted.size
  deleted.next = deleted.prev = null

  if (next === deleted) {
    head = null
  } else {
    if (head === deleted) head = next
    prev.next = next
    next.prev = prev
  }
}

export function cleanup() {
  if (lruSize <= maxLruSize) return

  const target = maxLruSize * 0.9
  while (lruSize > target && head !== null) {
    const tail = head.prev
    if (tail !== null) deleteMapEntry(tail)
  }
}
