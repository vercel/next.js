import type { Queue } from './queue-interface'

export type QueueItem<T> = ActiveQueueItem<T> | ClearedQueueItem

type ActiveQueueItem<T> = {
  isCleared: false
  data: T
}
type ClearedQueueItem = {
  isCleared: true
  data: null
}

export class ArrayQueue<T> implements Queue<T, QueueItem<T>> {
  items: QueueItem<T>[] = []

  remove(item: QueueItem<T>): boolean {
    return clearQueueItem(item)
  }

  push(data: T): QueueItem<T> {
    const item: QueueItem<T> = {
      isCleared: false,
      data,
    }
    this.items.push(item)
    return item
  }

  takeNext(): T | null {
    // Find the first (if any) queued immediate that wasn't cleared.
    // We don't remove immediates from the array when they're cleared,
    // so this requires some legwork to exclude (and possibly drop) cleared items.

    let firstActiveItem: ActiveQueueItem<T> | null = null
    let firstActiveItemIndex = -1
    for (let i = 0; i < this.items.length; i++) {
      const item = this.items[i]
      if (!item.isCleared) {
        firstActiveItem = item
        firstActiveItemIndex = i
        break
      }
    }

    if (firstActiveItem === null) {
      // We didn't find an active item.

      // If the queue isn't empty, then it must only contain cleared items. Empty it.
      if (this.items.length > 0) {
        this.items.length = 0
      }

      return null
    }

    // Remove all items up to and including `nextActiveItemIndex` from the this.items.
    // (if it's not the first item, then it must be preceded by cleared items, which we want to drop anyway)
    if (firstActiveItemIndex === 0) {
      // Fast path - drop the first item
      // (`splice` creates a result array for the removed items, so this is more efficient)
      this.items.shift()
    } else {
      this.items.splice(0, firstActiveItemIndex + 1)
    }

    const data = firstActiveItem.data
    clearQueueItem(firstActiveItem)
    return data
  }

  clear() {
    const { items } = this
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      clearQueueItem(item)
    }
    items.length = 0
  }
}

function clearQueueItem(item: QueueItem<any>) {
  if (!item.isCleared) {
    const clearedItem = item as unknown as ClearedQueueItem
    clearedItem.isCleared = true
    clearedItem.data = null
    return true
  }
  return false
}
