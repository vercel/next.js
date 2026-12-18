import { expect, test, vi } from 'vitest'
import { join } from 'path'
import { isValidElement, type ReactElement } from 'react'

const root = process.cwd()

vi.doMock('@/lib/users', () => import(join(root, 'lib/users.ts')))

function findElements(
  node: unknown,
  type: unknown,
  found: ReactElement[] = []
) {
  if (Array.isArray(node))
    node.forEach((child) => findElements(child, type, found))
  else if (isValidElement(node)) {
    const element = node as ReactElement<{ children?: unknown }>
    if (element.type === type) found.push(element)
    findElements(element.props.children, type, found)
  }
  return found
}

test('ProfileCard sends UserBadge only what it renders', async () => {
  const { getUser } = await import(join(root, 'lib/users.ts'))
  const { ProfileCard } = await import(
    join(root, 'components/profile-card.tsx')
  )
  const { UserBadge } = await import(join(root, 'components/user-badge.tsx'))
  const user = await getUser()

  const badges = findElements(await ProfileCard({ user }), UserBadge)
  expect(badges.length).toBeGreaterThan(0)
  for (const badge of badges) {
    const payload = JSON.stringify(badge.props)
    expect(payload).toContain(user.name)
    expect(payload).not.toContain(user.billingToken)
  }
})
