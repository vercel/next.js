'use server'

import { revalidateTag } from 'next/cache'
import { appendPost, getPosts } from '@/lib/posts'

export async function renamePost(title: string) {
  appendPost(title)
  revalidateTag('post', 'max')
}

export async function createPostAndReturn(title: string) {
  appendPost(title)
  revalidateTag('posts', 'max')
  return await getPosts()
}
