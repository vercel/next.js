'use server'

import { refresh, updateTag } from 'next/cache'
import { resetState } from '../state'

export async function resetInlineCacheAction() {
  updateTag('inline-form-reload')
  resetState('inline')
}

export async function rerenderInlinePageAction() {
  refresh()
}
