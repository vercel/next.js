import React from 'react'

export const revalidate = 0

export default function Layout({ children }) {
  console.log('rendering dynamic layout')

  return (
    <div>
      <p id="random-number">{Math.random()}</p>

      {children}
    </div>
  )
}
