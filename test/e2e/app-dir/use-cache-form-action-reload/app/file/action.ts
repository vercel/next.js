'use server'

import { refresh, updateTag } from 'next/cache'
import { resetState } from '../state'

export async function resetFileCacheAction() {
  updateTag('file-form-reload')
  resetState('file')
}

export async function rerenderFilePageAction() {
  refresh()
}
