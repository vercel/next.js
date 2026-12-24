import React from 'react'

export const dynamic = 'force-dynamic'

export default function Layout({ children }) {
  console.log('rendering dynamic layout')

  return (
    <div>
      <p id="random-number">{Math.random()}</p>

      {children}
    </div>
  )
}
