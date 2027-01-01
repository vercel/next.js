import { deleteMapEntry } from './cache-map'
import type { UnknownMapEntry } from './cache-map'

// We use an LRU for memory management. We must update this whenever we add or
// remove a new cache entry, or when an entry changes size.

let head: UnknownMapEntry | null = null
let lruSize = 0
// TODO: I chose the max size somewhat arbitrarily. Consider setting this based
// on navigator.deviceMemory, or some other heuristic. We should make this
// customizable via the Next.js config, too.
const maxLruSize = 50 * 1024 * 1024 // 50 MB

let scheduleCleanup: (() => void) | null = null

export function setLruCleanupScheduler(fn: () => void): void {
  scheduleCleanup = fn
}

export function lruPut(node: UnknownMapEntry) {
  if (head === node) {
    // Already at the head
    return
  }

  const { prev, next } = node
  if (next === null || prev === null) {
    // This is an insertion
    lruSize += node.size
    // Whenever we add an entry, check if we've exceeded the max size. We don't
    // evict entries immediately; ping the prefetch scheduler so it runs
    // cleanup() once queued tasks and in-progress requests finish.
    if (lruSize > maxLruSize) {
      scheduleCleanup?.()
    }
  } else {
    // This is a move. Remove from its current position.
    prev.next = next
    next.prev = prev
  }

  // Move to the front of the list
  if (head === null) {
    // This is the first entry
    node.prev = node.next = node
  } else {
    // Add to the front of the list
    const tail = head.prev
    node.prev = tail
    // In practice, this is never null, but that isn't encoded in the type
    if (tail !== null) {
      tail.next = node
    }
    node.next = head
    head.prev = node
  }
  head = node
}

export function updateLruSize(node: UnknownMapEntry, newNodeSize: number) {
  // This is a separate function from `put` so that we can resize the entry
  // regardless of whether it's currently being tracked by the LRU.
  const diff = newNodeSize - node.size
  node.size = newNodeSize
  if (node.next !== null) {
    // Update the total LRU size and schedule cleanup if over budget.
    lruSize += diff
    if (lruSize > maxLruSize) {
      scheduleCleanup?.()
    }
  }
}

export function deleteFromLru(deleted: UnknownMapEntry) {
  const { prev, next } = deleted
  if (next === null || prev === null) {
    // Already deleted
    return
  }

  lruSize -= deleted.size
  deleted.next = deleted.prev = null

  // Remove from the list
  if (next === deleted) {
    // This was the last entry
    head = null
  } else {
    if (head === deleted) {
      head = next
    }
    prev.next = next
    next.prev = prev
  }
}

export function cleanup() {
  if (lruSize <= maxLruSize) {
    return
  }

  // Evict entries until we're at 90% capacity. We can assume this won't
  // infinite loop because even if `maxLruSize` were 0, eventually
  // `deleteFromLru` sets `head` to `null` when we run out entries.
  const target = maxLruSize * 0.9
  while (lruSize > target && head !== null) {
    const tail = head.prev
    // In practice, this is never null, but that isn't encoded in the type.
    // Delete the entry from the map. In turn, this will remove it from the LRU.
    if (tail !== null) {
      deleteMapEntry(tail)
    }
  }
}
