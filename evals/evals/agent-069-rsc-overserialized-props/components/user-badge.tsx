'use client'

export function UserBadge({
  name,
}: {
  name: string
  billingToken?: string
}) {
  return <span>{name}</span>
}
