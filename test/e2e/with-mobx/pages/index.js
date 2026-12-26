import { observer } from 'mobx-react-lite'
import { useState } from 'react'
import { StoreProvider, useStore } from '../components/StoreProvider'

const StoreValue = observer(function StoreValue() {
  const store = useStore()

  return (
    <>
      <p id="store-value">{store.lastUpdate}</p>
      <button
        id="update-store"
        onClick={() => store.hydrate({ lastUpdate: 2000 })}
      >
        Update store
      </button>
    </>
  )
})

export default function Page() {
  const [renderCount, setRenderCount] = useState(0)
  const [initialState, setInitialState] = useState({ lastUpdate: 1000 })

  return (
    <>
      <button id="rerender" onClick={() => setRenderCount(renderCount + 1)}>
        Rerender {renderCount}
      </button>
      <button
        id="update-initial-state"
        onClick={() => setInitialState({ lastUpdate: 3000 })}
      >
        Apply server state
      </button>
      <StoreProvider initialState={initialState}>
        <StoreValue />
      </StoreProvider>
    </>
  )
}
