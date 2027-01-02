import { extractSourcePageFromFlightRouterState } from '../../client/components/router-reducer/compute-changed-path'
import {
  transportNodeToFlightRouterState,
  type TransportNode,
} from './rsc-transport'

function createSlot(segment: string): TransportNode {
  return {
    s: segment,
    c: new Map([['children', { s: '__PAGE__' }]]),
  }
}

describe('transportNodeToFlightRouterState', () => {
  it('keeps the previous named slot order for array index keys', () => {
    const node: TransportNode = {
      s: '',
      c: new Map([
        ['sidebar', createSlot('sidebar')],
        ['10', createSlot('ten')],
        ['children', createSlot('children')],
        ['2', createSlot('two')],
        ['modal', createSlot('modal')],
      ]),
    }

    const tree = transportNodeToFlightRouterState(node, '')

    expect(tree[1].map(([parallelRouteKey]) => parallelRouteKey)).toEqual([
      'children',
      '2',
      '10',
      'sidebar',
      'modal',
    ])
  })

  it('uses the first numeric slot when no children slot exists', () => {
    const tree = transportNodeToFlightRouterState(
      {
        s: '',
        c: new Map([
          ['10', createSlot('ten')],
          ['2', createSlot('two')],
        ]),
      },
      ''
    )

    expect(extractSourcePageFromFlightRouterState(tree)).toBe('/two/page')
  })
})
