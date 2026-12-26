import { startTransition, useEffect, useState } from 'react'
import type { CacheNode } from '../../shared/lib/app-router-types'
import type { RouteTree } from './segment-cache/cache'

export function useLayoutCacheNode(tree: RouteTree<CacheNode>) {
  const node = tree.slots === null ? null : tree.data
  const [current, setCurrent] = useState(node)
  const deferRefresh =
    tree.isSharedLayout === true &&
    current !== null &&
    node !== null &&
    node !== current &&
    node.bfcacheId === current.bfcacheId

  // A navigation can reuse a layout of an uncommitted refresh. Commit the
  // new page under the visible layout, then retry just the layout update.
  useEffect(() => {
    if (deferRefresh) {
      startTransition(() => setCurrent(node))
    }
  }, [deferRefresh, node])

  if (deferRefresh) return current
  if (node !== current) setCurrent(node)
  return tree.data
}
