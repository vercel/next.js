import { InvariantError } from '../shared/lib/invariant-error'

/**
 * This is an intrusive queue, which means that the pointers to the
 * next/previous elements are stored on the queued object itself.
 *
 * We also store the owner (the queue that the item belongs to)
 * to ensure consistency -- an object can only belong to one
 * intrusive queue at a time.
 * */
type HasIntrusiveNodePointers<TSelf, TQueue> = {
  _owner: TQueue | null
  _prev: TSelf | null
  _next: TSelf | null
}

// Disable assertions in production builds.
const ENABLE_ASSERTIONS = process.env.NODE_ENV === 'test'

export type Queue<Node extends HasIntrusiveNodePointers<Node, Queue<Node>>> = {
  first: Node | null
  last: Node | null
}

export function create<
  Node extends HasIntrusiveNodePointers<Node, Queue<Node>>,
>(): Queue<Node> {
  return { first: null, last: null }
}

export function push<Node extends HasIntrusiveNodePointers<Node, Queue<Node>>>(
  queue: Queue<Node>,
  node: Node
) {
  if (ENABLE_ASSERTIONS) assertEnds(queue)

  if (node._prev !== null || node._next !== null || node._owner !== null) {
    throw new InvariantError('Expected node to be detached when adding')
  }

  node._owner = queue

  if (queue.first === null || queue.last === null) {
    // Empty queue. The ne wnode becomes `first`/`last`.
    queue.first = queue.last = node
    return node
  }

  // Non-empty queue. The new node becomes `last`.
  connectNodes(queue.last, node)
  queue.last = node
  return node
}

/** Pop the first node of the queue. */
export function takeNext<
  Node extends HasIntrusiveNodePointers<Node, Queue<Node>>,
>(queue: Queue<Node>): Node | null {
  if (ENABLE_ASSERTIONS) assertEnds(queue)

  const first = queue.first
  if (first === null) {
    return null
  }

  // Detach the first node.
  const next = first._next
  first._next = null
  first._owner = null

  if (next !== null) {
    // There's another node after `first`. Make it the new `first`.
    next._prev = null
    queue.first = next
  } else {
    // We've removed the last remaining node.
    queue.first = queue.last = null
  }

  return first
}

export function remove<
  Node extends HasIntrusiveNodePointers<Node, Queue<Node>>,
>(queue: Queue<Node>, node: Node): boolean {
  if (ENABLE_ASSERTIONS) assertEnds(queue)

  const owner = node._owner
  if (owner === null) {
    // Already detached.
    return false
  }
  if (owner !== queue) {
    throw new InvariantError(
      "Cannot remove a node from a queue it doesn't belong to"
    )
  }

  if (queue.first === null || queue.last === null) {
    return false
  }

  const prev = node._prev
  const next = node._next

  // Detach the node from the queue and its neighbors.
  node._owner = null
  if (prev !== null) node._prev = prev._next = null
  if (next !== null) node._next = next._prev = null

  if (prev !== null && next !== null) {
    // The node is somewhere in the middle.
    // Connect its neighbors.
    connectNodes(prev, next)
    return true
  }

  if (prev === null) {
    // This is the first node.
    // `next` becomes the first node.
    queue.first = next
  }
  if (next === null) {
    // This is the last node.
    // `prev` becomes the last node.
    queue.last = prev
  }
  return true
}

export function clear<Node extends HasIntrusiveNodePointers<Node, Queue<Node>>>(
  queue: Queue<Node>
) {
  if (ENABLE_ASSERTIONS) assertEnds(queue)

  if (queue.first === null) {
    return
  }

  let node: Node | null = queue.first
  queue.first = queue.last = null

  while (node !== null) {
    const next: Node | null = node._next
    node._prev = node._next = node._owner = null
    node = next
  }
}

export function isEmpty<
  Node extends HasIntrusiveNodePointers<Node, Queue<Node>>,
>(queue: Queue<Node>) {
  if (ENABLE_ASSERTIONS) assertEnds(queue)

  return queue.first === null
}

function assertEnds<Node extends HasIntrusiveNodePointers<Node, Queue<Node>>>(
  queue: Queue<Node>
) {
  const { first, last } = queue
  if (first !== null) {
    if (first._prev !== null) {
      throw new InvariantError('Expected `first` to not have `_prev` set')
    }
    if (last === null) {
      throw new InvariantError('`first` is set but `last` is unset')
    }
  }
  if (last !== null) {
    if (last._next !== null) {
      throw new InvariantError('Expected `last` to not have `_next` set')
    }
    if (first === null) {
      throw new InvariantError('`first` is unset but `last` is set')
    }
  }
}

function connectNodes<Node extends HasIntrusiveNodePointers<Node, Queue<Node>>>(
  one: Node,
  two: Node
) {
  one._next = two
  two._prev = one
}
