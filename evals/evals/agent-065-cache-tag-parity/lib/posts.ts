import { cacheTag } from 'next/cache'

const posts = [
  { id: '1', title: 'Welcome' },
  { id: '2', title: 'Release Notes' },
]

export async function getPosts() {
  'use cache'
  cacheTag('posts')
  return posts
}

export function appendPost(title: string) {
  posts.push({ id: String(posts.length + 1), title })
}
