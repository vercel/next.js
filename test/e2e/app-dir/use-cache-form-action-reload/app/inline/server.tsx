import { cacheTag } from 'next/cache'
import { FormClient } from '../form-client'
import { readState, writeState } from '../state'
import { rerenderInlinePageAction, resetInlineCacheAction } from './action'

export function InlineDirective() {
  const captured = 'captured'

  async function cachedAction(formData: FormData) {
    'use cache'
    cacheTag('inline-form-reload')
    const message = String(formData.get('message'))
    const state = readState('inline')
    state.executionCount++
    state.result = `${captured} + ${message}`
    state.entries = Array.from(formData.entries()).map(([k, v]) => [
      k,
      String(v),
    ])
    writeState('inline', state)
  }

  const state = readState('inline')
  return (
    <>
      <FormClient
        action={cachedAction}
        state={state}
        title="Inline directive"
      />
      <form action={resetInlineCacheAction}>
        <button id="reset-cache">Reset cache</button>
      </form>
      <form action={rerenderInlinePageAction}>
        <button id="rerender-page">Re-render page</button>
      </form>
    </>
  )
}
