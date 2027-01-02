import { FormClient } from '../form-client'
import { readState } from '../state'
import { rerenderFilePageAction, resetFileCacheAction } from './action'
import { cachedFileAction } from './action-cached'

export function FileDirective() {
  const state = readState('file')
  return (
    <>
      <FormClient
        action={cachedFileAction}
        state={state}
        title="File directive"
      />
      <form action={resetFileCacheAction}>
        <button id="reset-cache">Reset cache</button>
      </form>
      <form action={rerenderFilePageAction}>
        <button id="rerender-page">Re-render page</button>
      </form>
    </>
  )
}
