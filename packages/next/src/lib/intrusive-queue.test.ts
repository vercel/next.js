import * as IntrusiveQueue from './intrusive-queue'

type Item = {
  _owner: IntrusiveQueue.Queue<Item> | null
  _prev: Item | null
  _next: Item | null

  value: number
}

function createItem(value: number): Item {
  return { _owner: null, _prev: null, _next: null, value }
}

describe('intrusive-queue', () => {
  it('returns null when taking from an empty queue', () => {
    const queue = IntrusiveQueue.create<Item>()

    expect(IntrusiveQueue.isEmpty(queue)).toBe(true)
    expect(IntrusiveQueue.takeNext(queue)).toBeNull()
  })

  it('yields items in insertion order', () => {
    const queue = IntrusiveQueue.create<Item>()
    IntrusiveQueue.push(queue, createItem(0))
    IntrusiveQueue.push(queue, createItem(1))
    IntrusiveQueue.push(queue, createItem(2))

    expect(IntrusiveQueue.isEmpty(queue)).toBe(false)
    expect(IntrusiveQueue.takeNext(queue)?.value).toBe(0)

    expect(IntrusiveQueue.isEmpty(queue)).toBe(false)
    expect(IntrusiveQueue.takeNext(queue)?.value).toBe(1)

    expect(IntrusiveQueue.isEmpty(queue)).toBe(false)
    expect(IntrusiveQueue.takeNext(queue)?.value).toBe(2)

    expect(IntrusiveQueue.takeNext(queue)).toBeNull()
    expect(IntrusiveQueue.isEmpty(queue)).toBe(true)
  })

  it('can add and take an item again after taking it', () => {
    const queue = IntrusiveQueue.create<Item>()
    const item = createItem(0)
    IntrusiveQueue.push(queue, item)
    IntrusiveQueue.push(queue, createItem(1))

    expect(IntrusiveQueue.takeNext(queue)).toBe(item)

    IntrusiveQueue.push(queue, item)

    expect(IntrusiveQueue.takeNext(queue)?.value).toBe(1)
    expect(IntrusiveQueue.takeNext(queue)?.value).toBe(0)
    expect(IntrusiveQueue.takeNext(queue)).toBeNull()
  })

  it.each([
    { position: 'first', index: 0, expected: [1, 2] },
    { position: 'middle', index: 1, expected: [0, 2] },
    { position: 'last', index: 2, expected: [0, 1] },
  ])(
    'removes the $position item and preserves the remaining order',
    ({ index, expected }) => {
      const queue = IntrusiveQueue.create<Item>()
      const items = [createItem(0), createItem(1), createItem(2)]
      for (const item of items) {
        IntrusiveQueue.push(queue, item)
      }

      expect(IntrusiveQueue.remove(queue, items[index])).toBe(true)

      for (const value of expected) {
        expect(IntrusiveQueue.takeNext(queue)?.value).toBe(value)
      }
      expect(IntrusiveQueue.takeNext(queue)).toBeNull()
    }
  )

  it('throws when adding the same item twice to the same queue', () => {
    const queue = IntrusiveQueue.create<Item>()
    const item = createItem(0)
    IntrusiveQueue.push(queue, item)

    expect(() => IntrusiveQueue.push(queue, item)).toThrow(
      'Expected node to be detached when adding'
    )

    expect(IntrusiveQueue.takeNext(queue)?.value).toBe(0)
    expect(IntrusiveQueue.takeNext(queue)).toBeNull()
  })

  it('throws when adding an item to multiple queues', () => {
    const queue = IntrusiveQueue.create<Item>()
    const otherQueue = IntrusiveQueue.create<Item>()
    const item = createItem(0)
    IntrusiveQueue.push(queue, item)

    expect(() => IntrusiveQueue.push(otherQueue, item)).toThrow(
      'Expected node to be detached when adding'
    )
  })

  it("throws when removing an item from a queue it doesn't belong to", () => {
    const queue = IntrusiveQueue.create<Item>()
    const otherQueue = IntrusiveQueue.create<Item>()
    const item = createItem(0)
    IntrusiveQueue.push(queue, item)

    expect(() => IntrusiveQueue.remove(otherQueue, item)).toThrow(
      "Cannot remove a node from a queue it doesn't belong to"
    )
  })

  it('returns false when removing an item that was already removed', () => {
    const queue = IntrusiveQueue.create<Item>()
    const item = createItem(0)
    IntrusiveQueue.push(queue, item)
    IntrusiveQueue.push(queue, createItem(1))

    expect(IntrusiveQueue.remove(queue, item)).toBe(true)
    expect(IntrusiveQueue.remove(queue, item)).toBe(false)

    expect(IntrusiveQueue.takeNext(queue)?.value).toBe(1)
    expect(IntrusiveQueue.takeNext(queue)).toBeNull()
  })

  it('can add and take an item again after removing it', () => {
    const queue = IntrusiveQueue.create<Item>()
    const item = createItem(0)
    IntrusiveQueue.push(queue, item)

    expect(IntrusiveQueue.remove(queue, item)).toBe(true)

    IntrusiveQueue.push(queue, item)

    expect(IntrusiveQueue.takeNext(queue)).toBe(item)
    expect(IntrusiveQueue.takeNext(queue)).toBeNull()
    expect(IntrusiveQueue.isEmpty(queue)).toBe(true)
  })

  it.each([
    { position: 'first', index: 0, expected: [1, 2, 0] },
    { position: 'middle', index: 1, expected: [0, 2, 1] },
    { position: 'last', index: 2, expected: [0, 1, 2] },
  ])('can re-add the removed $position item', ({ index, expected }) => {
    const queue = IntrusiveQueue.create<Item>()
    const items = [createItem(0), createItem(1), createItem(2)]
    for (const item of items) {
      IntrusiveQueue.push(queue, item)
    }

    expect(IntrusiveQueue.remove(queue, items[index])).toBe(true)

    IntrusiveQueue.push(queue, items[index])

    for (const value of expected) {
      expect(IntrusiveQueue.takeNext(queue)?.value).toBe(value)
    }
    expect(IntrusiveQueue.takeNext(queue)).toBeNull()
  })

  it('becomes empty after removing the last remaining item', () => {
    const queue = IntrusiveQueue.create<Item>()
    const item = createItem(0)
    IntrusiveQueue.push(queue, item)

    expect(IntrusiveQueue.remove(queue, item)).toBe(true)

    expect(IntrusiveQueue.takeNext(queue)).toBeNull()
    expect(IntrusiveQueue.isEmpty(queue)).toBe(true)
  })

  it('allows clearing an empty queue', () => {
    const queue = IntrusiveQueue.create<Item>()

    IntrusiveQueue.clear(queue)

    expect(IntrusiveQueue.takeNext(queue)).toBeNull()
    expect(IntrusiveQueue.isEmpty(queue)).toBe(true)
  })

  it('becomes empty after clearing', () => {
    const queue = IntrusiveQueue.create<Item>()
    IntrusiveQueue.push(queue, createItem(0))
    IntrusiveQueue.push(queue, createItem(1))
    IntrusiveQueue.push(queue, createItem(2))

    IntrusiveQueue.clear(queue)

    expect(IntrusiveQueue.takeNext(queue)).toBeNull()
    expect(IntrusiveQueue.isEmpty(queue)).toBe(true)
  })

  it('can add and take items again after clearing', () => {
    const queue = IntrusiveQueue.create<Item>()
    const items = [createItem(0), createItem(1), createItem(2)]
    for (const item of items) {
      IntrusiveQueue.push(queue, item)
    }

    IntrusiveQueue.clear(queue)

    for (const item of items) {
      IntrusiveQueue.push(queue, item)
    }

    expect(IntrusiveQueue.takeNext(queue)?.value).toBe(0)
    expect(IntrusiveQueue.takeNext(queue)?.value).toBe(1)
    expect(IntrusiveQueue.takeNext(queue)?.value).toBe(2)
    expect(IntrusiveQueue.takeNext(queue)).toBeNull()
    expect(IntrusiveQueue.isEmpty(queue)).toBe(true)
  })
})
