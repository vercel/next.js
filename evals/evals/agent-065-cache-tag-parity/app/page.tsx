import { getPosts } from '@/lib/posts'

export default async function PostsPage() {
  const posts = await getPosts()
  return (
    <main>
      <h1>Posts</h1>
      <ul>
        {posts.map((p) => (
          <li key={p.id}>{p.title}</li>
        ))}
      </ul>
    </main>
  )
}
