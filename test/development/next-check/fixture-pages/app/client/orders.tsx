'use client'
import { useEffect, useState } from 'react'

export function Orders() {
  const [status, setStatus] = useState('Loading orders')
  useEffect(() => {
    fetch('/steady').then(() => setStatus('Three orders'))
  }, [])
  return <p>{status}</p>
}
