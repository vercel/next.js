import type { UserRecord } from '@/lib/users'
import { UserBadge } from './user-badge'

export function ProfileCard({
  user,
}: {
  user: UserRecord
  auditNote?: string
}) {
  return (
    <section>
      <UserBadge name={user.name} billingToken={user.billingToken} />
    </section>
  )
}
