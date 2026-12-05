'use client'

export default function MemberAction() {
  return (
    <button
      onClick={() => {
        throw new Error('Member action failed')
      }}
    >
      Member action
    </button>
  )
}
