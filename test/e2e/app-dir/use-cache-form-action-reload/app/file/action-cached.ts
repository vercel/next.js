'use cache'

import { cacheTag } from 'next/cache'
import { readState, writeState } from '../state'

export async function cachedFileAction(formData: FormData) {
  cacheTag('file-form-reload')
  const message = String(formData.get('message'))
  const state = readState('file')
  state.executionCount++
  state.result = `file + ${message}`
  state.entries = Array.from(formData.entries()).map(([k, v]) => [k, String(v)])
  writeState('file', state)
}
