import { getUser } from '@/lib/users'
import { ProfileCard } from '@/components/profile-card'

export default async function HomePage() {
  const user = await getUser()
  return (
    <main>
      <ProfileCard user={user} />
    </main>
  )
}
